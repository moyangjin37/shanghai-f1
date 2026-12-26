( function () {

	/**
	 * CinematicSSAOPass —— 半分辨率 SSAO（颜色 + AO 单次合成）
	 *
	 * 依赖（需先加载）：
	 *   vendor/three.min.js（r128）
	 *   vendor/postprocessing/Pass.js（提供 THREE.Pass / THREE.FullScreenQuad）
	 *
	 * 集成方式：
	 *   const ssao = new THREE.CinematicSSAOPass( scene, camera, width, height );
	 *   // width/height 是最终渲染目标像素尺寸（已经乘过 devicePixelRatio）
	 *   composer.addPass( ssao );               // 放在 UnrealBloomPass 之前
	 *   // composer 末尾已有的 GammaCorrectionShader 保持不变，本 pass 不做 gamma
	 *   // composer.setSize(cssW, cssH) 会自动调用 ssao.setSize(最终像素宽, 最终像素高)
	 *
	 * 可调参数（this.params）：
	 *   radius          世界/视图空间采样半径，单位米，默认 0.5
	 *   intensity       合成强度，0 关闭、1 为默认，默认 1.0
	 *   bias            自遮挡偏移，单位米，默认 0.01
	 *   maxDistance     超过该距离（米）淡出 AO，默认 350；天空/远山不受影响
	 *   blurSigma       半分辨率双边模糊的高斯 sigma（像素），默认 2.6
	 *   blurDepthSigma  模糊时按深度拒绝邻居的 sigma（米），默认 0.2；
	 *                     实际阈值还会随距离放宽（+视深 4%），避免远处斜坡
	 *                     把纵向模糊完全关掉后留下横向 AO 条纹
	 *   updateIntervalMs  AO 更新间隔（毫秒），默认 0（每帧更新）；
	 *                     设为 16/33 时，间隔不足的帧复用上一帧 AO，但仍合成颜色
	 *
	 * 其它可写字段：
	 *   enabled         继承自 THREE.Pass；置 false 时本 pass 仅直通颜色
	 *   useSceneDepth   默认 true。readBuffer.depthTexture 可用时，用主场景深度
	 *                     重建法线，跳过额外的半分辨率场景法线渲染（性能模式）；
	 *                     无外部深度 / 场景不支持时自动回退法线 pass
	 *   excludeObjects  额外排除的 Object3D 数组（可传 Group），默认 []
	 *   invalidateExclusions()  立即刷新透明/天空/排除对象的隐藏缓存
	 *
	 * 说明：
	 *   - 回退模式下法线+深度 pass 以半分辨率离屏渲染，使用 MeshNormalMaterial
	 *     覆盖材质；深度来自 DepthTexture（WebGL2 为 24 位），在视图空间按“米”比较，
	 *     不使用归一化深度差，因此 near=0.2 / far=26000 也能得到稳定的 AO。
	 *   - 主深度接入契约：在 composer 的 readBuffer 上附加 DepthTexture
	 *     （DepthFormat + NearestFilter，WebGL2 建议 UnsignedIntType）。
	 *     EffectComposer 在启停不同 pass 时可能改为把另一个 render target 当作
	 *     readBuffer，因此请给两个 composer render target 都附加 DepthTexture；
	 *     指向没有深度纹理的目标时会自动回退法线 pass（可用 this.isUsingSceneDepth
	 *     观察当前最后一次 AO 更新是否走了主深度模式）。
	 *     透明物体若在主颜色 pass 中 depthWrite:true（玻璃、烟雾、贴片、Sprite 光晕等），
	 *     其深度也会进入主深度，可能被 AO 当作遮挡物；建议这些材质保持
	 *     depthWrite:false，或对个别场景关闭 useSceneDepth 使用回退模式。
	 *     useSceneDepth 模式不执行 excludeObjects / 透明隐藏逻辑（已经不再额外渲染
	 *     场景）；这些对象仍会通过主深度参与 AO。
	 *   - 构造第 5 个参数可传 { halfFloatAO: true }，AO 原始/模糊目标改用
	 *     HalfFloatType，避免 8 位 AO 在平坦地形上出现横向色阶；这需要
	 *     WebGL2 且可渲染半浮点颜色缓冲，不支持时保持 UnsignedByteType。
	 *   - AO 旋转改用 Interleaved Gradient Noise（不再使用 4×4 噪声贴图），
	 *     避免规则屏门/横条；半分辨率 AO 使用 13-tap 可分离深度双边模糊，
	 *     深度权重会容忍远处地形的正常坡度（不再只做横向模糊）。
	 *   - 天空通过多重手段处理：法线 pass 前隐藏 transparent / depthWrite=false /
	 *     BackSide / 名称含 sky 的对象；shader 内再按 depth≈1 和相机距离舍弃，
	 *     所以即使天空球没被识别，也不会在天空区域产生错误 AO。
	 *   - 透明物体每秒重新收集一次，隐藏列表每帧只做 visible 快照并恢复；
	 *     不会修改任何对象的材质。异常时同样会在 finally 中恢复。
	 *   - 内部自动恢复：renderer 当前 render target、autoClear*、clearColor、
	 *     shadowMap.autoUpdate/needsUpdate、scene.overrideMaterial、
	 *     scene.background，以及被隐藏对象的 visible。
	 */

	const KERNEL_SIZE = 16;
	const EXCLUSION_REFRESH_MS = 1000;
	const AO_MAX_DARKENING = 0.8; // 最暗 clamp 到 0.2，避免大面积压黑

	const VERTEX_SHADER = `
		varying vec2 vUv;

		void main() {

			vUv = uv;
			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );

		}
	`;

	const AO_FRAGMENT_SHADER = `
		#include <packing>

		#define KERNEL_SIZE ${ KERNEL_SIZE }

		uniform sampler2D tNormal;
		uniform sampler2D tDepth;

		uniform mat4 uProjectionMatrix;
		uniform mat4 uInverseProjectionMatrix;
		uniform mat4 uCameraWorldMatrix;
		uniform vec3 uCameraWorldPosition;
		uniform float uCameraNear;
		uniform float uCameraFar;
		uniform float uRadius;
		uniform float uBias;
		uniform float uMaxDistance;
		uniform vec2 uDepthTexelSize;
		uniform vec3 uKernel[ KERNEL_SIZE ];

		varying vec2 vUv;

		vec3 reconstructViewPosition( vec2 uv, float depth ) {

			vec4 clip = vec4( uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0 );
			vec4 view = uInverseProjectionMatrix * clip;
			return view.xyz / view.w;

		}

		// 无纹理的屏幕空间旋转噪声：避免 4×4 贴图平铺产生的屏门/横条。
		float interleavedGradientNoise( vec2 position ) {

			vec3 magic = vec3( 0.06711056, 0.00583715, 52.9829189 );
			return fract( magic.z * fract( dot( position, magic.xy ) ) );

		}

#ifdef SCENE_DEPTH
		// 从主场景深度重建视图空间法线。邻居深度跳变（轮廓/透明边缘）时
		// 退回单边差分；两个方向都不可用时返回零向量，让 AO 保持 1，避免脏数据。
		vec3 reconstructViewNormal( vec2 uv, float centerDepth, float centerViewZ ) {

			vec3 centerPosition = reconstructViewPosition( uv, centerDepth );
			// 半分辨率 AO 每个像素跨 2 个主深度纹素；用 1 个纹素做差分时，
			// 远处平地的 24 位深度量化会被放大成横条法线噪声。按 AO 的采样
			// 间距取邻居，既更稳也更贴合半分辨率 AO 的像素中心。
			vec2 texel = uDepthTexelSize * 2.0;

			float depthRight = texture2D( tDepth, uv + vec2( texel.x, 0.0 ) ).x;
			float depthLeft = texture2D( tDepth, uv - vec2( texel.x, 0.0 ) ).x;
			float depthUp = texture2D( tDepth, uv + vec2( 0.0, texel.y ) ).x;
			float depthDown = texture2D( tDepth, uv - vec2( 0.0, texel.y ) ).x;

			float viewZRight = perspectiveDepthToViewZ( depthRight, uCameraNear, uCameraFar );
			float viewZLeft = perspectiveDepthToViewZ( depthLeft, uCameraNear, uCameraFar );
			float viewZUp = perspectiveDepthToViewZ( depthUp, uCameraNear, uCameraFar );
			float viewZDown = perspectiveDepthToViewZ( depthDown, uCameraNear, uCameraFar );

			// 允许平滑表面上的距离变化，拒绝跨物体的深度跳变。
			float maxDelta = max( uRadius, abs( centerViewZ ) * 0.03 );
			bool validRight = depthRight < 0.999999 && abs( viewZRight - centerViewZ ) <= maxDelta;
			bool validLeft = depthLeft < 0.999999 && abs( viewZLeft - centerViewZ ) <= maxDelta;
			bool validUp = depthUp < 0.999999 && abs( viewZUp - centerViewZ ) <= maxDelta;
			bool validDown = depthDown < 0.999999 && abs( viewZDown - centerViewZ ) <= maxDelta;

			vec3 dx = vec3( 0.0 );
			if ( validRight && validLeft ) {

				// 中心差分同时利用两侧深度，抵消远处深度量化造成的
				// 单边差分噪声；只有一侧可用时才退回单边。
				dx = reconstructViewPosition( uv + vec2( texel.x, 0.0 ), depthRight )
					- reconstructViewPosition( uv - vec2( texel.x, 0.0 ), depthLeft );

			} else if ( validRight ) {

				dx = reconstructViewPosition( uv + vec2( texel.x, 0.0 ), depthRight ) - centerPosition;

			} else if ( validLeft ) {

				dx = centerPosition - reconstructViewPosition( uv - vec2( texel.x, 0.0 ), depthLeft );

			}

			vec3 dy = vec3( 0.0 );
			if ( validUp && validDown ) {

				dy = reconstructViewPosition( uv + vec2( 0.0, texel.y ), depthUp )
					- reconstructViewPosition( uv - vec2( 0.0, texel.y ), depthDown );

			} else if ( validUp ) {

				dy = reconstructViewPosition( uv + vec2( 0.0, texel.y ), depthUp ) - centerPosition;

			} else if ( validDown ) {

				dy = centerPosition - reconstructViewPosition( uv - vec2( 0.0, texel.y ), depthDown );

			}

			vec3 normal = cross( dx, dy );
			float lengthSq = dot( normal, normal );
			if ( lengthSq < 0.00000001 ) return vec3( 0.0 );

			normal *= inversesqrt( lengthSq );
			// 可见表面的法线朝向相机（视图空间 +z）。
			if ( normal.z < 0.0 ) normal = - normal;
			return normal;

		}
#endif

		void main() {

			float depth = texture2D( tDepth, vUv ).x;

			// 清屏 / 天空 / 无穷远：AO 系数保持 1。
			if ( depth >= 0.999999 ) {

				gl_FragColor = vec4( 1.0 );
				return;

			}

			float viewZ = perspectiveDepthToViewZ( depth, uCameraNear, uCameraFar );
			vec3 viewPosition = reconstructViewPosition( vUv, depth );

			// 只用相机附近的像素参与 AO，远处淡出；天空球半径 15000 也会被挡掉。
			vec3 worldPosition = ( uCameraWorldMatrix * vec4( viewPosition, 1.0 ) ).xyz;
			float cameraDistance = distance( worldPosition, uCameraWorldPosition );
			if ( cameraDistance >= uMaxDistance ) {

				gl_FragColor = vec4( 1.0 );
				return;

			}

			#ifdef SCENE_DEPTH
				vec3 normal = reconstructViewNormal( vUv, depth, viewZ );
			#else
				vec3 normal = texture2D( tNormal, vUv ).xyz * 2.0 - 1.0;
			#endif
			if ( dot( normal, normal ) < 0.0001 ) {

				gl_FragColor = vec4( 1.0 );
				return;

			}
			normal = normalize( normal );

			float rotation = interleavedGradientNoise( gl_FragCoord.xy ) * 6.28318530718;
			vec3 randomVec = vec3( cos( rotation ), sin( rotation ), 0.0 );
			vec3 tangent = randomVec - normal * dot( randomVec, normal );
			if ( dot( tangent, tangent ) < 0.0001 ) {

				vec3 fallbackAxis = abs( normal.y ) < 0.99 ? vec3( 0.0, 1.0, 0.0 ) : vec3( 1.0, 0.0, 0.0 );
				tangent = cross( fallbackAxis, normal );

			}
			tangent = normalize( tangent );
			vec3 bitangent = cross( normal, tangent );
			mat3 tbn = mat3( tangent, bitangent, normal );

			float occlusion = 0.0;

			// GLSL ES 1.0：固定次数的循环，采样核放在 uniform 数组里（每帧复用）。
			for ( int i = 0; i < KERNEL_SIZE; i ++ ) {

				vec3 samplePosition = viewPosition + tbn * uKernel[ i ] * uRadius;
				vec4 clipPosition = uProjectionMatrix * vec4( samplePosition, 1.0 );
				if ( clipPosition.w <= 0.0 ) continue;

				vec2 sampleUv = clipPosition.xy / clipPosition.w * 0.5 + 0.5;
				if ( sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0 ) continue;

				float sampleDepth = texture2D( tDepth, sampleUv ).x;
				if ( sampleDepth >= 0.999999 ) continue; // 天空不能当遮挡物

				float sampleViewZ = perspectiveDepthToViewZ( sampleDepth, uCameraNear, uCameraFar );
				float rangeCheck = smoothstep( 0.0, 1.0, uRadius / max( abs( viewZ - sampleViewZ ), 0.0001 ) );

				// 视图空间 z（负数）：“样本后面的真实几何”才算遮挡；bias 防自遮挡。
				if ( sampleViewZ >= samplePosition.z + uBias ) {

					occlusion += rangeCheck;

				}

			}

			occlusion /= float( KERNEL_SIZE );
			float ao = clamp( 1.0 - occlusion * ${ AO_MAX_DARKENING.toFixed( 2 ) }, 0.2, 1.0 );

			// 距离淡出，避免远处 AO 采样半径小于一个像素时出现闪烁/噪点。
			float distanceFade = 1.0 - smoothstep( uMaxDistance * 0.75, uMaxDistance, cameraDistance );
			ao = mix( 1.0, ao, distanceFade );

			gl_FragColor = vec4( vec3( ao ), 1.0 );

		}
	`;

	const BLUR_FRAGMENT_SHADER = `
		#include <packing>

		uniform sampler2D tAO;
		uniform sampler2D tDepth;
		uniform vec2 uDirection;
		uniform float uCameraNear;
		uniform float uCameraFar;
		uniform float uBlurSigma;
		uniform float uDepthSigma;

		varying vec2 vUv;

		float linearDepth( vec2 uv ) {

			return - perspectiveDepthToViewZ( texture2D( tDepth, uv ).x, uCameraNear, uCameraFar );

		}

		void main() {

			float centerDepth = linearDepth( vUv );
			float sigma = max( uBlurSigma, 0.0001 );
			float invTwoSigmaSq = 0.5 / ( sigma * sigma );

			// 远处的深度差按距离放大，避免 1px 覆盖很多米时把模糊完全关死。
			// 远处地面在屏幕上的纵向深度变化很大；旧版 0.5% 的相对阈值会把
			// 纵向模糊全部拒绝，只剩横向模糊，AO 噪声就表现为横向色条。
			// 4% 仍能挡住真正的轮廓跳变，同时让平坦/缓坡地形恢复双向平滑。
			float depthSigma = max( uDepthSigma, 0.0001 ) + centerDepth * 0.04;
			float invTwoDepthSigmaSq = 0.5 / ( depthSigma * depthSigma );

			float sum = 0.0;
			float total = 0.0;

			// 13 tap 可分离高斯 + 深度双边权重；深度跳变处拒绝邻居，避免轮廓光晕。
			for ( int i = - 6; i <= 6; i ++ ) {

				float fi = float( i );
				vec2 uv = vUv + uDirection * fi;
				if ( uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 ) continue;

				float w = exp( - fi * fi * invTwoSigmaSq );
				float depthDelta = linearDepth( uv ) - centerDepth;
				float depthWeight = exp( - depthDelta * depthDelta * invTwoDepthSigmaSq );

				sum += texture2D( tAO, uv ).r * w * depthWeight;
				total += w * depthWeight;

			}

			float ao = total > 0.0001 ? sum / total : texture2D( tAO, vUv ).r;
			gl_FragColor = vec4( vec3( ao ), 1.0 );

		}
	`;

	const COMPOSITE_FRAGMENT_SHADER = `
		uniform sampler2D tDiffuse;
		uniform sampler2D tAO;
		uniform float uStrength;

		varying vec2 vUv;

		void main() {

			vec4 color = texture2D( tDiffuse, vUv );
			float ao = texture2D( tAO, vUv ).r;
			float factor = clamp( 1.0 - ( 1.0 - ao ) * max( uStrength, 0.0 ), 0.0, 1.0 );

			// 保持线性空间；不对 alpha 做任何改变。
			gl_FragColor = vec4( color.rgb * factor, color.a );

		}
	`;

	function nowMs() {

		if ( typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ) {

			return performance.now();

		}

		return Date.now();

	}

	function finiteNumber( value, fallback ) {

		const number = Number( value );
		return isFinite( number ) ? number : fallback;

	}

	// 固定种子：同一次启动内噪声/采样核稳定，不依赖 Math.random，也不会每帧重建。
	function createRandom( seed ) {

		let state = seed >>> 0;
		return function () {

			state = ( state * 1664525 + 1013904223 ) >>> 0;
			return state / 4294967296;

		};

	}

	function createKernel() {

		const random = createRandom( 0xc0ffee );
		const kernel = [];

		for ( let i = 0; i < KERNEL_SIZE; i ++ ) {

			const sample = new THREE.Vector3(
				random() * 2.0 - 1.0,
				random() * 2.0 - 1.0,
				random()
			);

			if ( sample.lengthSq() < 0.000001 ) sample.set( 0.0, 0.0, 1.0 );
			sample.normalize();
			sample.multiplyScalar( random() );

			const scale = i / KERNEL_SIZE;
			sample.multiplyScalar( 0.1 + 0.9 * scale * scale );
			kernel.push( sample );

		}

		return kernel;

	}

	class CinematicSSAOPass extends THREE.Pass {

		constructor( scene, camera, width, height, options ) {

			super();

			this.scene = scene || null;
			this.camera = camera || null;

			// 契约字段：颜色 + AO 单次合成，取 readBuffer、写 writeBuffer。
			this.enabled = true;
			this.needsSwap = true;
			this.clear = false;

			// 性能模式：readBuffer 带深度时跳过额外的场景法线渲染；不可用自动回退。
			this.useSceneDepth = true;
			this.useHalfFloatAO = !!( options && options.halfFloatAO );

			this.width = Math.max( 1, Math.floor( finiteNumber( width, 1 ) ) );
			this.height = Math.max( 1, Math.floor( finiteNumber( height, 1 ) ) );
			this.halfWidth = Math.max( 1, Math.floor( this.width * 0.5 ) );
			this.halfHeight = Math.max( 1, Math.floor( this.height * 0.5 ) );

			// 移动端默认：半径 0.5m、强度 1.0、bias 1cm。
			this.params = {
				radius: 0.5,
				intensity: 1.0,
				bias: 0.01,
				maxDistance: 350.0,
				blurSigma: 2.6,
				blurDepthSigma: 0.2,
				updateIntervalMs: 0.0
			};

			this.excludeObjects = [];

			// WebGL2 用 24 位深度；WebGL1 在首次 render 时回退到 16 位。
			this._depthType = THREE.UnsignedIntType;
			this._rendererChecked = false;
			this._supported = true;
			this._warned = false;

			this._kernel = createKernel();
			// 旧字段保留（4×4 噪声贴图已由 shader 内 IGN 取代）。
			this.noiseTexture = null;

			this._normalClearColor = new THREE.Color( 0.5, 0.5, 0.5 );
			this._whiteColor = new THREE.Color( 1.0, 1.0, 1.0 );
			this._savedClearColor = new THREE.Color();

			this._hiddenList = [];
			this._hiddenSet = new Set();
			this._savedVisibility = [];
			this._lastCollectTime = - 1e12;
			this._exclusionsDirty = true;

			// AO 更新节流缓存：首次渲染 / setSize / 失败后都会重置。
			this._hasValidAO = false;
			this._lastAOUpdateTime = - 1e12;
			this.isUsingSceneDepth = false;

			this.normalTarget = null;
			this.aoTarget = null;
			this.blurTarget = null;

			this._createTargets();
			this._createMaterials();

			this.fsQuad = new THREE.FullScreenQuad( this.compositeMaterial );
			this._updateTargetUniforms();

		}

		_createTargets() {

			this._disposeTargets();

			const w = this.halfWidth;
			const h = this.halfHeight;

			// 法线 + 深度（半分辨率）。
			const normalTarget = new THREE.WebGLRenderTarget( w, h, {
				minFilter: THREE.NearestFilter,
				magFilter: THREE.NearestFilter,
				format: THREE.RGBAFormat,
				type: THREE.UnsignedByteType,
				depthBuffer: true,
				stencilBuffer: false
			} );
			normalTarget.texture.name = 'CinematicSSAO.normal';
			normalTarget.texture.generateMipmaps = false;
			normalTarget.texture.encoding = THREE.LinearEncoding;

			const depthTexture = new THREE.DepthTexture( w, h, this._depthType );
			depthTexture.name = 'CinematicSSAO.depth';
			depthTexture.format = THREE.DepthFormat;
			depthTexture.minFilter = THREE.NearestFilter;
			depthTexture.magFilter = THREE.NearestFilter;
			depthTexture.generateMipmaps = false;
			normalTarget.depthTexture = depthTexture;

			// AO 原始结果与模糊中间结果（半分辨率，RGB 存 AO 系数）。
			// 支持半浮点的设备用 RGBA16F 保存，避免 AO 梯度被量化成横条。
			const aoType = this.useHalfFloatAO ? THREE.HalfFloatType : THREE.UnsignedByteType;
			const aoTarget = new THREE.WebGLRenderTarget( w, h, {
				minFilter: THREE.LinearFilter,
				magFilter: THREE.LinearFilter,
				format: THREE.RGBAFormat,
				type: aoType,
				depthBuffer: false,
				stencilBuffer: false
			} );
			aoTarget.texture.name = 'CinematicSSAO.ao';
			aoTarget.texture.generateMipmaps = false;
			aoTarget.texture.encoding = THREE.LinearEncoding;

			const blurTarget = new THREE.WebGLRenderTarget( w, h, {
				minFilter: THREE.LinearFilter,
				magFilter: THREE.LinearFilter,
				format: THREE.RGBAFormat,
				type: aoType,
				depthBuffer: false,
				stencilBuffer: false
			} );
			blurTarget.texture.name = 'CinematicSSAO.blur';
			blurTarget.texture.generateMipmaps = false;
			blurTarget.texture.encoding = THREE.LinearEncoding;

			this.normalTarget = normalTarget;
			this.aoTarget = aoTarget;
			this.blurTarget = blurTarget;

		}

		_disposeTargets() {

			if ( this.normalTarget ) {

				this.normalTarget.dispose(); // r128 会一并释放 depthTexture
				this.normalTarget = null;

			}

			if ( this.aoTarget ) {

				this.aoTarget.dispose();
				this.aoTarget = null;

			}

			if ( this.blurTarget ) {

				this.blurTarget.dispose();
				this.blurTarget = null;

			}

		}

		_createMaterials() {

			this.normalMaterial = new THREE.MeshNormalMaterial( {
				side: THREE.FrontSide
			} );
			// r128 按对象是否为 SkinnedMesh 决定是否启用；静态网格不受影响。
			this.normalMaterial.skinning = true;

			// 两个 AO 变体：法线贴图模式（回退）与主深度重建法线模式（高性能）。
			this.aoMaterial = this._createAOMaterial( 'CinematicSSAO.AO', {} );
			this.aoSceneDepthMaterial = this._createAOMaterial( 'CinematicSSAO.SceneDepthAO', { SCENE_DEPTH: 1 } );
			this._aoMaterials = [ this.aoMaterial, this.aoSceneDepthMaterial ];

			this.blurMaterial = new THREE.ShaderMaterial( {
				name: 'CinematicSSAO.Blur',
				defines: {},
				uniforms: {
					tAO: { value: null },
					tDepth: { value: null },
					uDirection: { value: new THREE.Vector2( 1.0, 0.0 ) },
					uCameraNear: { value: 0.1 },
					uCameraFar: { value: 1000.0 },
					uBlurSigma: { value: this.params.blurSigma },
					uDepthSigma: { value: this.params.blurDepthSigma }
				},
				vertexShader: VERTEX_SHADER,
				fragmentShader: BLUR_FRAGMENT_SHADER,
				depthTest: false,
				depthWrite: false,
				transparent: false,
				blending: THREE.NoBlending
			} );

			this.compositeMaterial = new THREE.ShaderMaterial( {
				name: 'CinematicSSAO.Composite',
				defines: {},
				uniforms: {
					tDiffuse: { value: null },
					tAO: { value: null },
					uStrength: { value: this.params.intensity }
				},
				vertexShader: VERTEX_SHADER,
				fragmentShader: COMPOSITE_FRAGMENT_SHADER,
				depthTest: false,
				depthWrite: false,
				transparent: false,
				blending: THREE.NoBlending
			} );

		}

		_createAOMaterial( name, defines ) {

			return new THREE.ShaderMaterial( {
				name: name,
				defines: defines,
				uniforms: {
					tNormal: { value: null },
					tDepth: { value: null },
					uProjectionMatrix: { value: new THREE.Matrix4() },
					uInverseProjectionMatrix: { value: new THREE.Matrix4() },
					uCameraWorldMatrix: { value: new THREE.Matrix4() },
					uCameraWorldPosition: { value: new THREE.Vector3() },
					uCameraNear: { value: 0.1 },
					uCameraFar: { value: 1000.0 },
					uRadius: { value: this.params.radius },
					uBias: { value: this.params.bias },
					uMaxDistance: { value: this.params.maxDistance },
					uDepthTexelSize: { value: new THREE.Vector2( 1.0, 1.0 ) },
					uKernel: { value: this._kernel }
				},
				vertexShader: VERTEX_SHADER,
				fragmentShader: AO_FRAGMENT_SHADER,
				depthTest: false,
				depthWrite: false,
				transparent: false,
				blending: THREE.NoBlending
			} );

		}

		_updateTargetUniforms() {

			for ( let i = 0; i < this._aoMaterials.length; i ++ ) {

				const ao = this._aoMaterials[ i ].uniforms;
				ao.tNormal.value = this.normalTarget.texture;
				ao.tDepth.value = this.normalTarget.depthTexture;

			}

			if ( this.blurMaterial ) {

				this.blurMaterial.uniforms.tDepth.value = this.normalTarget.depthTexture;

			}

			if ( this.compositeMaterial ) {

				this.compositeMaterial.uniforms.tAO.value = this.aoTarget.texture;

			}

		}

		setSize( width, height ) {

			const w = Math.max( 1, Math.floor( finiteNumber( width, 1 ) ) );
			const h = Math.max( 1, Math.floor( finiteNumber( height, 1 ) ) );

			if ( w === this.width && h === this.height && this.normalTarget ) {

				// 即使尺寸没变，也把缓存的 AO 视为失效，下次 render 立即刷新。
				this._resetAOCache();
				return;

			}

			this.width = w;
			this.height = h;
			// 半分辨率 AO，尺寸与任务约定一致。
			this.halfWidth = Math.max( 1, Math.floor( w * 0.5 ) );
			this.halfHeight = Math.max( 1, Math.floor( h * 0.5 ) );

			this._createTargets();
			this._updateTargetUniforms();
			this._resetAOCache();

		}

		invalidateExclusions() {

			this._exclusionsDirty = true;

		}

		_checkRenderer( renderer ) {

			this._rendererChecked = true;

			const capabilities = renderer.capabilities || {};

			if ( capabilities.logarithmicDepthBuffer ) {

				// 对数深度与按线性视图深度的重建不兼容，直接退化为直通。
				this._disable( 'CinematicSSAOPass: logarithmicDepthBuffer is not supported; SSAO disabled.' );
				return;

			}

			const isWebGL2 = capabilities.isWebGL2 === true;
			const targetDepthType = isWebGL2 ? THREE.UnsignedIntType : THREE.UnsignedShortType;

			if ( ! isWebGL2 ) {

				const depthExt = renderer.extensions && typeof renderer.extensions.get === 'function'
					? renderer.extensions.get( 'WEBGL_depth_texture' )
					: null;

				if ( ! depthExt ) {

					this._disable( 'CinematicSSAOPass: WEBGL_depth_texture is unavailable; SSAO disabled.' );
					return;

				}

			}

			if ( targetDepthType !== this._depthType ) {

				this._depthType = targetDepthType;

				try {

					this._createTargets();
					this._updateTargetUniforms();
					this._resetAOCache();

				} catch ( error ) {

					this._disable( 'CinematicSSAOPass: failed to create depth targets.', error );

				}

			}

		}

		_resetAOCache() {

			this._hasValidAO = false;
			this._lastAOUpdateTime = - 1e12;
			this.isUsingSceneDepth = false;

		}

		_disable( message, error ) {

			this._supported = false;
			this._resetAOCache();

			if ( this._warned ) return;
			this._warned = true;

			if ( typeof console !== 'undefined' && console.warn ) {

				console.warn( message, error && error.message ? error.message : ( error || '' ) );

			}

		}

		_refreshHiddenListIfNeeded() {

			const now = nowMs();

			if ( ! this._exclusionsDirty && ( now - this._lastCollectTime ) < EXCLUSION_REFRESH_MS ) return;

			const list = this._hiddenList;
			const seen = this._hiddenSet;
			const scene = this.scene;

			list.length = 0;
			seen.clear();

			const add = ( object ) => {

				if ( ! object || object === scene ) return;
				if ( object.isLight || object.isCamera ) return;
				if ( typeof object.visible !== 'boolean' ) return;
				if ( seen.has( object ) ) return;
				seen.add( object );
				list.push( object );

			};

			// 显式排除（可传 Group，隐藏 Group 会一并隐藏子节点）。
			const excluded = this.excludeObjects;
			if ( Array.isArray( excluded ) ) {

				for ( let i = 0; i < excluded.length; i ++ ) add( excluded[ i ] );

			}

			if ( scene && typeof scene.traverse === 'function' ) {

				scene.traverse( ( object ) => {

					if ( ! object || object === scene ) return;
					if ( object.isLight || object.isCamera ) return;

					const userData = object.userData;
					if ( userData && ( userData.ssao === false || userData.noSSAO === true ) ) {

						add( object );
						return;

					}

					const name = object.name;
					if ( name && /sky|atmos|backdrop/i.test( name ) ) {

						add( object );
						return;

					}

					if ( object.isMesh ) {

						if ( this._shouldExcludeMesh( object ) ) add( object );
						return;

					}

					// 精灵/粒子/线（车灯光晕、烟雾、光束等）不写入 SSAO 深度。
					if ( object.isSprite || object.isPoints || object.isLine ) {

						add( object );

					}

				} );

			}

			this._lastCollectTime = now;
			this._exclusionsDirty = false;

		}

		_shouldExcludeMesh( object ) {

			const material = object.material;
			if ( ! material ) return false;

			const materials = Array.isArray( material ) ? material : [ material ];

			for ( let i = 0; i < materials.length; i ++ ) {

				const m = materials[ i ];
				if ( ! m ) continue;

				const userData = m.userData;
				if ( userData && ( userData.ssao === false || userData.noSSAO === true ) ) return true;
				if ( m.transparent === true ) return true;
				if ( m.depthWrite === false ) return true;
				if ( m.side === THREE.BackSide ) return true;

			}

			return false;

		}

		_updateCameraUniforms() {

			const camera = this.camera;

			if ( typeof camera.updateWorldMatrix === 'function' ) {

				camera.updateWorldMatrix( true, false );

			} else if ( typeof camera.updateMatrixWorld === 'function' ) {

				camera.updateMatrixWorld();

			}

			const near = finiteNumber( camera.near, 0.1 );
			const far = finiteNumber( camera.far, 1000.0 );

			for ( let i = 0; i < this._aoMaterials.length; i ++ ) {

				const ao = this._aoMaterials[ i ].uniforms;
				ao.uProjectionMatrix.value.copy( camera.projectionMatrix );
				ao.uInverseProjectionMatrix.value.copy( camera.projectionMatrix ).invert();
				ao.uCameraNear.value = near;
				ao.uCameraFar.value = far;
				ao.uCameraWorldMatrix.value.copy( camera.matrixWorld );
				ao.uCameraWorldPosition.value.setFromMatrixPosition( camera.matrixWorld );

			}

			const blur = this.blurMaterial.uniforms;
			blur.uCameraNear.value = near;
			blur.uCameraFar.value = far;

		}

		_renderComposite( renderer, writeBuffer, readBuffer, strength ) {

			if ( ! readBuffer || ! readBuffer.texture ) return;

			const target = this.renderToScreen ? null : writeBuffer;
			if ( ! this.renderToScreen && ! target ) return;

			const uniforms = this.compositeMaterial.uniforms;
			uniforms.tDiffuse.value = readBuffer.texture;
			uniforms.tAO.value = this.aoTarget ? this.aoTarget.texture : null;
			uniforms.uStrength.value = strength;

			this.fsQuad.material = this.compositeMaterial;
			renderer.setRenderTarget( target );

			if ( this.clear ) {

				renderer.clear( renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil );

			}

			this.fsQuad.render( renderer );

		}

		render( renderer, writeBuffer, readBuffer ) {

			if ( ! renderer || ! readBuffer || ! readBuffer.texture || ! this.fsQuad || ! this.compositeMaterial ) return;

			if ( ! this._rendererChecked ) this._checkRenderer( renderer );

			const canRun = this.enabled &&
				this._supported &&
				this.scene &&
				this.camera &&
				this.camera.isPerspectiveCamera !== false &&
				this.camera.projectionMatrix &&
				this.camera.matrixWorld;

			if ( ! canRun ) {

				this._renderComposite( renderer, writeBuffer, readBuffer, 0.0 );
				return;

			}

			const params = this.params;
			const radius = Math.max( 0.001, finiteNumber( params.radius, 0.5 ) );
			const intensity = Math.max( 0.0, finiteNumber( params.intensity, 1.0 ) );
			const bias = Math.max( 0.0, finiteNumber( params.bias, 0.01 ) );
			const maxDistance = Math.max( 0.01, finiteNumber( params.maxDistance, 350.0 ) );
			const blurSigma = Math.max( 0.1, finiteNumber( params.blurSigma, 2.6 ) );
			const blurDepthSigma = Math.max( 0.001, finiteNumber( params.blurDepthSigma, 0.2 ) );
			const updateIntervalMs = Math.max( 0.0, finiteNumber( params.updateIntervalMs, 0.0 ) );
			// 以帧开始时间计算节流，避免 AO 自身耗时把 16ms/33ms 间隔撑成更低频率。
			const frameTime = nowMs();

			// ---- 识别主渲染 readBuffer 上附加的 DepthTexture ----
			let sceneDepthTexture = null;
			let sceneDepthWidth = 0;
			let sceneDepthHeight = 0;

			if ( this.useSceneDepth !== false ) {

				const candidate = readBuffer.depthTexture;
				if ( candidate && candidate.isDepthTexture ) {

					let depthWidth = finiteNumber( readBuffer.width, 0.0 );
					let depthHeight = finiteNumber( readBuffer.height, 0.0 );
					if ( ! ( depthWidth > 0.0 && depthHeight > 0.0 ) ) {

						const image = candidate.image;
						depthWidth = finiteNumber( image && image.width, 0.0 );
						depthHeight = finiteNumber( image && image.height, 0.0 );

					}

					const isWebGL2 = !! ( renderer.capabilities && renderer.capabilities.isWebGL2 );
					const formatSupported = isWebGL2 || candidate.format === undefined || candidate.format === THREE.DepthFormat;
					if ( depthWidth > 0.0 && depthHeight > 0.0 && formatSupported ) {

						sceneDepthTexture = candidate;
						sceneDepthWidth = depthWidth;
						sceneDepthHeight = depthHeight;

					}

				}

			}

			// ---- AO 更新节流：间隔不足时复用上一帧 AO，只合成颜色 ----
			let updateDue = ! this._hasValidAO || updateIntervalMs <= 0.0;
			if ( ! updateDue ) {

				const elapsed = frameTime - this._lastAOUpdateTime;
				if ( ! ( elapsed >= 0.0 && elapsed < updateIntervalMs ) ) updateDue = true;

			}

			if ( ! updateDue ) {

				this._renderComposite( renderer, writeBuffer, readBuffer, intensity );
				return;

			}

			const sceneDepthMode = sceneDepthTexture !== null;

			// ---- 每帧从传入相机取矩阵 / near / far，绝不写死 ----
			this._updateCameraUniforms();

			for ( let i = 0; i < this._aoMaterials.length; i ++ ) {

				const aoUniforms = this._aoMaterials[ i ].uniforms;
				aoUniforms.uRadius.value = radius;
				aoUniforms.uBias.value = bias;
				aoUniforms.uMaxDistance.value = maxDistance;

			}

			if ( sceneDepthMode ) {

				// 主深度模式：法线由深度重建，不需要额外的场景法线渲染。
				this.aoSceneDepthMaterial.uniforms.tDepth.value = sceneDepthTexture;
				this.aoSceneDepthMaterial.uniforms.uDepthTexelSize.value.set( 1.0 / sceneDepthWidth, 1.0 / sceneDepthHeight );
				this.aoSceneDepthMaterial.uniforms.tNormal.value = this.normalTarget.texture;

			} else {

				this.aoMaterial.uniforms.tNormal.value = this.normalTarget.texture;
				this.aoMaterial.uniforms.tDepth.value = this.normalTarget.depthTexture;

			}

			const blurUniforms = this.blurMaterial.uniforms;
			blurUniforms.uBlurSigma.value = blurSigma;
			blurUniforms.uDepthSigma.value = blurDepthSigma;
			blurUniforms.tDepth.value = sceneDepthMode ? sceneDepthTexture : this.normalTarget.depthTexture;

			// ---- 保存所有会被临时修改的渲染状态 ----
			const previousTarget = renderer.getRenderTarget();
			const previousAutoClear = renderer.autoClear;
			const previousAutoClearColor = renderer.autoClearColor;
			const previousAutoClearDepth = renderer.autoClearDepth;
			const previousAutoClearStencil = renderer.autoClearStencil;
			const previousClearAlpha = renderer.getClearAlpha();
			// r128 的 getClearColor 必须传入目标 Color，否则会打印弃用警告。
			renderer.getClearColor( this._savedClearColor );

			const shadowMap = renderer.shadowMap;
			const previousShadowAutoUpdate = shadowMap ? shadowMap.autoUpdate : undefined;
			const previousShadowNeedsUpdate = shadowMap ? shadowMap.needsUpdate : undefined;

			const scene = this.scene;
			const previousOverrideMaterial = scene.overrideMaterial;
			const previousBackground = scene.background;

			let hidden = null;
			let hiddenCount = 0;
			let aoValid = false;

			try {

				renderer.autoClear = true;
				renderer.autoClearColor = true;
				renderer.autoClearDepth = true;
				renderer.autoClearStencil = true;

				if ( ! sceneDepthMode ) {

					// ---- 1. 回退模式：透明/天空对象临时隐藏（约每秒刷新一次缓存） ----
					this._refreshHiddenListIfNeeded();
					hidden = this._hiddenList;
					const savedVisibility = this._savedVisibility;

					for ( let i = 0; i < hidden.length; i ++ ) {

						const object = hidden[ i ];
						savedVisibility[ i ] = object.visible;
						object.visible = false;
						hiddenCount = i + 1;

					}

					if ( shadowMap ) {

						// 不让额外的法线 pass 重新烘阴影，也不消费主循环的 needsUpdate。
						shadowMap.autoUpdate = false;
						shadowMap.needsUpdate = false;

					}

					scene.overrideMaterial = this.normalMaterial;
					scene.background = null; // 背景只清为 0.5 法线，深度保持 1
					renderer.setClearColor( this._normalClearColor, 1.0 );
					renderer.setRenderTarget( this.normalTarget );
					renderer.render( scene, this.camera );

				}

				// ---- 2. AO（半分辨率） ----
				// 清屏色用白色（AO=1）：即使 shader 编译失败，画面也不会被压黑。
				renderer.setClearColor( this._whiteColor, 1.0 );

				if ( sceneDepthMode ) {

					// 主深度模式：法线在 shader 内从 depth 重建，跳过整个场景法线渲染。
					this.fsQuad.material = this.aoSceneDepthMaterial;

				} else {

					this.aoMaterial.uniforms.tNormal.value = this.normalTarget.texture;
					this.aoMaterial.uniforms.tDepth.value = this.normalTarget.depthTexture;
					this.blurMaterial.uniforms.tDepth.value = this.normalTarget.depthTexture;
					this.fsQuad.material = this.aoMaterial;

				}

				renderer.setRenderTarget( this.aoTarget );
				this.fsQuad.render( renderer );

				// ---- 3. 可分离双边模糊（半分辨率，11 tap） ----
				blurUniforms.tAO.value = this.aoTarget.texture;
				blurUniforms.uDirection.value.set( 1.0 / this.halfWidth, 0.0 );
				this.fsQuad.material = this.blurMaterial;
				renderer.setRenderTarget( this.blurTarget );
				this.fsQuad.render( renderer );

				blurUniforms.tAO.value = this.blurTarget.texture;
				blurUniforms.uDirection.value.set( 0.0, 1.0 / this.halfHeight );
				this.fsQuad.material = this.blurMaterial;
				renderer.setRenderTarget( this.aoTarget );
				this.fsQuad.render( renderer );

				aoValid = true;

			} catch ( error ) {

				// 任何一步失败都退回“颜色直通”，并保证下面的 finally 恢复现场。
				this._disable( 'CinematicSSAOPass: render failed; SSAO disabled for this session.', error );

			} finally {

				if ( hidden ) {

					for ( let i = 0; i < hiddenCount; i ++ ) {

						hidden[ i ].visible = this._savedVisibility[ i ];

					}

				}

				scene.overrideMaterial = previousOverrideMaterial;
				scene.background = previousBackground;

				if ( shadowMap ) {

					shadowMap.autoUpdate = previousShadowAutoUpdate;
					shadowMap.needsUpdate = previousShadowNeedsUpdate;

				}

				renderer.autoClear = previousAutoClear;
				renderer.autoClearColor = previousAutoClearColor;
				renderer.autoClearDepth = previousAutoClearDepth;
				renderer.autoClearStencil = previousAutoClearStencil;
				renderer.setClearColor( this._savedClearColor, previousClearAlpha );
				renderer.setRenderTarget( previousTarget );

			}

			// ---- 4. 颜色 × AO 输出到 writeBuffer（或 renderToScreen） ----
			if ( aoValid ) {

				this._hasValidAO = true;
				this._lastAOUpdateTime = frameTime;
				this.isUsingSceneDepth = sceneDepthMode;

			} else {

				this._resetAOCache();

			}

			this._renderComposite( renderer, writeBuffer, readBuffer, aoValid ? intensity : 0.0 );

		}

		dispose() {

			// 已释放的 pass 若还在 composer 中，跳过即可退化为直通，避免写入未初始化缓冲。
			this.enabled = false;
			this._supported = false;
			this._resetAOCache();

			this._disposeTargets();

			if ( this.noiseTexture ) {

				this.noiseTexture.dispose();
				this.noiseTexture = null;

			}

			if ( this.normalMaterial ) {

				this.normalMaterial.dispose();
				this.normalMaterial = null;

			}

			if ( this.aoMaterial ) {

				this.aoMaterial.dispose();
				this.aoMaterial = null;

			}

			if ( this.aoSceneDepthMaterial ) {

				this.aoSceneDepthMaterial.dispose();
				this.aoSceneDepthMaterial = null;

			}

			this._aoMaterials = [];

			if ( this.blurMaterial ) {

				this.blurMaterial.dispose();
				this.blurMaterial = null;

			}

			if ( this.compositeMaterial ) {

				this.compositeMaterial.dispose();
				this.compositeMaterial = null;

			}

			// 注意：FullScreenQuad 的几何体由 vendor/postprocessing/Pass.js 全局共享，
			// 这里不调用 fsQuad.dispose()，否则会连带释放其它 pass 的共用几何体。
			this.fsQuad = null;
			this._hiddenList.length = 0;
			this._hiddenSet.clear();

		}

	}

	THREE.CinematicSSAOPass = CinematicSSAOPass;

} )();
