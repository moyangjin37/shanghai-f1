( function () {

  /**
 * Gamma Correction Shader
 * http://en.wikipedia.org/wiki/gamma_correction
 * Project modification: optional per-pixel dithering via Three's DITHERING
 * define plus two additional interleaved-gradient-noise dithers (one static,
 * one animated per frame), used by the final cinematic pass to hide 8-bit
 * output banding in smooth gradients. The material must set dithering=true
 * for the built-in first pass. uDitherFrame is updated by the game each frame.
 */
	const GammaCorrectionShader = {
		uniforms: {
			'tDiffuse': {
				value: null
			},
			'uDitherFrame': {
				value: 0
			}
		},
		vertexShader:
  /* glsl */
  `

		varying vec2 vUv;

		void main() {

			vUv = uv;
			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );

		}`,
		fragmentShader:
  /* glsl */
  `

		uniform sampler2D tDiffuse;
		uniform float uDitherFrame;

		varying vec2 vUv;

		#include <common>
		#include <dithering_pars_fragment>

		float f1OutputDither( vec2 p ) {
			return fract( 52.9829189 * fract( dot( p, vec2( 0.06711056, 0.00583715 ) ) ) );
		}

		void main() {

			vec4 tex = texture2D( tDiffuse, vUv );

			gl_FragColor = LinearTosRGB( tex ); // optional: LinearToGamma( tex, float( GAMMA_FACTOR ) );
			#include <dithering_fragment>

			// Two independent IGN layers. The first is static and grain-free
			// at the game's pixel density; the second is shifted every frame
			// so a fixed 8-bit contour is broken over time as well. Combined
			// with Three's built-in ±0.5 LSB dither the peak is ±1.25 LSB,
			// which targets the remaining SSAO/composer gradients without
			// turning the whole image into visible noise.
			vec2 fc = gl_FragCoord.xy;
			vec3 ext = vec3(
				f1OutputDither( fc ),
				f1OutputDither( fc + vec2( 17.0, 31.0 ) ),
				f1OutputDither( fc + vec2( 43.0, 11.0 ) )
			);
			vec2 ft = fc + vec2( uDitherFrame * 17.0, uDitherFrame * 31.0 );
			vec3 extT = vec3(
				f1OutputDither( ft ),
				f1OutputDither( ft + vec2( 11.0, 47.0 ) ),
				f1OutputDither( ft + vec2( 53.0, 19.0 ) )
			);
			gl_FragColor.rgb += ( ext + extT - 1.0 ) / 255.0 * 0.75;

		}`
	};

	THREE.GammaCorrectionShader = GammaCorrectionShader;

} )();
