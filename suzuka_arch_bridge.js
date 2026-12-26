/*
 * Procedural skew arch for the Suzuka crossover.
 * Integration: add this file after THREE is loaded, then call
 *   scene.add(window.buildSuzukaArchBridge({
 *     THREE, suzukaCrossing, trackCurve, ROAD_W, fenceOffset
 *   }));
 * No terrain or route data is changed by this module.
 */
(function (root) {
  'use strict';

  root.buildSuzukaArchBridge = function buildSuzukaArchBridge(ctx) {
    const THREE = ctx && ctx.THREE;
    const crossing = ctx && ctx.suzukaCrossing;
    const trackCurve = ctx && ctx.trackCurve;
    const roadWidth = Number(ctx && ctx.ROAD_W) || 13.5;
    const fenceOffset = Number(ctx && ctx.fenceOffset) || (roadWidth * 0.5 + 2.0);
    if (!THREE || !crossing || !crossing.low || !crossing.high || !trackCurve) {
      throw new Error('Suzuka arch needs THREE, suzukaCrossing.low/high and trackCurve');
    }

    const group = new THREE.Group();
    const low = crossing.low;
    const high = crossing.high;
    const lowT = new THREE.Vector3(low.tan.x, 0, low.tan.z).normalize();
    const lowR = new THREE.Vector3(low.right.x, 0, low.right.z).normalize();
    const origin = new THREE.Vector3((low.p.x + high.p.x) * 0.5, 0, (low.p.z + high.p.z) * 0.5);
    const lowY = low.p.y;
    const highY = high.p.y;
    const clearanceHalf = roadWidth * 0.5 + 3.5;
    const pierOffset = clearanceHalf + 2.35;
    const tunnelHalfLength = 16.5;
    const springY = lowY + 0.55;
    const intradosCrownY = highY - 2.8;
    const extradosCrownY = highY - 1.38;
    const outerHalf = clearanceHalf + 1.85;
    const pierBottom = lowY - 4.8;
    const pierTop = springY + 1.42;
    const piersHeight = pierTop - pierBottom;
    const yaw = Math.atan2(lowT.x, lowT.z);

    const stone = new THREE.MeshStandardMaterial({ color: 0x8b8278, roughness: 0.91, metalness: 0.02 });
    const stoneLight = new THREE.MeshStandardMaterial({ color: 0xb2a89b, roughness: 0.88, metalness: 0.01 });
    const stoneDark = new THREE.MeshStandardMaterial({ color: 0x55514d, roughness: 0.96, metalness: 0.0, side: THREE.DoubleSide });
    const capStone = new THREE.MeshStandardMaterial({ color: 0xaaa197, roughness: 0.86, metalness: 0.02 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x4a5158, roughness: 0.7, metalness: 0.28 });

    function world(x, y, z) {
      return new THREE.Vector3(
        origin.x + lowR.x * x + lowT.x * z,
        y,
        origin.z + lowR.z * x + lowT.z * z
      );
    }

    function addBox(width, height, depth, x, y, z, material) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
      mesh.position.copy(world(x, y, z));
      mesh.rotation.y = yaw;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
      return mesh;
    }

    function innerHeight(theta) {
      return springY + (intradosCrownY - springY) * Math.sin(theta);
    }
    function outerHeight(theta) {
      return springY + 1.42 + (extradosCrownY - springY - 1.42) * Math.sin(theta);
    }

    // Two substantial abutment walls sit outside the lower track's catch fences.
    // Their inner faces are at ±12.05 m; road plus fence envelope is about ±8.75 m.
    const pierY = (pierBottom + pierTop) * 0.5;
    for (const side of [-1, 1]) {
      addBox(2.0, piersHeight, tunnelHalfLength * 2 + 1.0,
        side * pierOffset, pierY, 0, stone);
      addBox(2.55, 0.58, tunnelHalfLength * 2 + 1.5,
        side * pierOffset, springY + 1.15, 0, capStone);
      // Shallow horizontal masonry courses give the abutments readable scale
      // without adding many separate stone blocks.
      for (let row = 0; row < 4; row++) {
        addBox(0.12, 0.11, tunnelHalfLength * 2 + 1.1,
          side * (pierOffset - 1.0), pierBottom + 1.0 + row * 1.3, 0, stoneLight);
      }
    }

    // Curved barrel shell: a continuous intrados ceiling plus the thicker
    // extrados band. Its length follows the lower road, making a skewed tunnel
    // long enough for the upper deck to pass obliquely through it.
    const thetaSteps = 48;
    const zSteps = 16;
    const shellPositions = [];
    const shellIndices = [];
    const innerPositions = [];
    const innerIndices = [];
    const vertexIndex = (layer, ti, zi) => (ti * (zSteps + 1) + zi) * 2 + layer;
    for (let ti = 0; ti <= thetaSteps; ti++) {
      const theta = Math.PI * ti / thetaSteps;
      const cs = Math.cos(theta);
      const innerX = clearanceHalf * cs;
      const outerX = outerHalf * cs;
      const innerY = innerHeight(theta);
      const outerY = outerHeight(theta);
      for (let zi = 0; zi <= zSteps; zi++) {
        const z = -tunnelHalfLength + (2 * tunnelHalfLength * zi / zSteps);
        for (const [x, y] of [[innerX, innerY], [outerX, outerY]]) {
          const p = world(x, y, z);
          shellPositions.push(p.x, p.y, p.z);
        }
        const q = world(innerX, innerY, z);
        innerPositions.push(q.x, q.y, q.z);
        if (ti < thetaSteps && zi < zSteps) {
          const outerA = vertexIndex(1, ti, zi), outerB = vertexIndex(1, ti + 1, zi);
          const outerC = vertexIndex(1, ti, zi + 1), outerD = vertexIndex(1, ti + 1, zi + 1);
          // Extrados surface over the full barrel.
          shellIndices.push(outerA, outerB, outerC, outerB, outerD, outerC);
          // End caps close the stone thickness at the two tunnel mouths.
          if (zi === 0 || zi === zSteps - 1) {
            const zCap = zi === 0 ? 0 : zSteps;
            const innerA = vertexIndex(0, ti, zCap), innerB = vertexIndex(0, ti + 1, zCap);
            const outerAtA = vertexIndex(1, ti, zCap), outerAtB = vertexIndex(1, ti + 1, zCap);
            shellIndices.push(innerA, outerAtA, innerB, outerAtA, outerAtB, innerB);
          }
          // Spring-side walls join the barrel to the abutment caps.
          if (ti === 0 || ti === thetaSteps) {
            const innerA = vertexIndex(0, ti, zi), outerAtA = vertexIndex(1, ti, zi);
            const innerC = vertexIndex(0, ti, zi + 1), outerAtC = vertexIndex(1, ti, zi + 1);
            shellIndices.push(innerA, innerC, outerAtA, innerC, outerAtC, outerAtA);
          }
          // Visible intrados ceiling beneath the vault.
          const ia = ti * (zSteps + 1) + zi, ib = (ti + 1) * (zSteps + 1) + zi;
          const ic = ti * (zSteps + 1) + zi + 1, id = (ti + 1) * (zSteps + 1) + zi + 1;
          innerIndices.push(ia, ib, ic, ib, id, ic);
        }
      }
    }
    const shellGeo = new THREE.BufferGeometry();
    shellGeo.setAttribute('position', new THREE.Float32BufferAttribute(shellPositions, 3));
    shellGeo.setIndex(shellIndices);
    shellGeo.computeVertexNormals();
    const shell = new THREE.Mesh(shellGeo, stoneLight);
    shell.castShadow = true;
    shell.receiveShadow = true;
    group.add(shell);

    const innerGeo = new THREE.BufferGeometry();
    innerGeo.setAttribute('position', new THREE.Float32BufferAttribute(innerPositions, 3));
    innerGeo.setIndex(innerIndices);
    innerGeo.computeVertexNormals();
    const soffit = new THREE.Mesh(innerGeo, stoneDark);
    soffit.castShadow = true;
    soffit.receiveShadow = true;
    group.add(soffit);

    // Repeated arch ribs and keystones make the barrel read as a masonry arch.
    for (const z of [-12.8, -6.4, 0, 6.4, 12.8]) {
      const points = [];
      for (let i = 0; i <= 32; i++) {
        const theta = Math.PI * i / 32;
        points.push(world(clearanceHalf * Math.cos(theta), innerHeight(theta) - 0.1, z));
      }
      const curve = new THREE.CatmullRomCurve3(points, false, 'centripetal');
      const rib = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.24, 6, false), capStone);
      rib.castShadow = true;
      rib.receiveShadow = true;
      group.add(rib);
      const key = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.82, 0.5), stoneLight);
      key.position.copy(world(0, intradosCrownY - 0.12, z));
      key.rotation.y = yaw;
      key.castShadow = true;
      group.add(key);
    }

    // Short wing walls blend the abutments into the slopes; their footprints stay
    // beyond the lower-road fence envelope and do not enter the arch opening.
    for (const side of [-1, 1]) {
      for (const zSide of [-1, 1]) {
        const wingHeight = Math.max(3.0, piersHeight * 0.58);
        const wing = addBox(1.5, wingHeight, 6.0,
          side * (pierOffset + 0.25), pierBottom + wingHeight * 0.5, zSide * 18.5, stone);
        wing.rotation.y = yaw + zSide * side * 0.13;
      }
    }

    // A compact deck beam follows the high race line and sits entirely below its
    // road surface. It joins the arch crown without covering the racing surface.
    const deckPositions = [];
    const deckIndices = [];
    const deckSteps = 36;
    const deckHalfWidth = Math.min(roadWidth * 0.5 + 1.25, fenceOffset - 0.75);
    const curveLength = trackCurve.getLength();
    const deckHalfLength = 18.5;
    for (let i = 0; i <= deckSteps; i++) {
      const along = -deckHalfLength + 2 * deckHalfLength * i / deckSteps;
      const t = ((high.t + along / curveLength) % 1 + 1) % 1;
      const p = trackCurve.getPointAt(t);
      const tangent = trackCurve.getTangentAt(t).normalize();
      const right = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize();
      const topY = p.y - 0.20;
      const bottomY = p.y - 1.55;
      for (const side of [-1, 1]) {
        const x = p.x + right.x * deckHalfWidth * side;
        const z = p.z + right.z * deckHalfWidth * side;
        deckPositions.push(x, topY, z, x, bottomY, z);
      }
      if (i < deckSteps) {
        const b = i * 4, n = b + 4;
        deckIndices.push(b, b + 2, n, b + 2, n + 2, n);
        deckIndices.push(b + 1, n + 1, b + 3, b + 3, n + 1, n + 3);
        deckIndices.push(b, n, b + 1, b + 1, n, n + 1);
        deckIndices.push(b + 2, b + 3, n + 2, b + 3, n + 3, n + 2);
      }
    }
    const deckGeo = new THREE.BufferGeometry();
    deckGeo.setAttribute('position', new THREE.Float32BufferAttribute(deckPositions, 3));
    deckGeo.setIndex(deckIndices);
    deckGeo.computeVertexNormals();
    const deck = new THREE.Mesh(deckGeo, stone);
    deck.castShadow = true;
    deck.receiveShadow = true;
    group.add(deck);

    // Low parapet caps along the upper bridge shoulders; existing track fencing
    // remains the primary safety barrier.
    for (const side of [-1, 1]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.86, deckHalfLength * 2), railMat);
      const hx = -high.tan.z, hz = high.tan.x;
      rail.position.set(
        high.p.x + hx * (deckHalfWidth - 0.24) * side,
        highY + 0.18,
        high.p.z + hz * (deckHalfWidth - 0.24) * side
      );
      rail.rotation.y = Math.atan2(high.tan.x, high.tan.z);
      rail.castShadow = true;
      group.add(rail);
    }

    return group;
  };
})(typeof window !== 'undefined' ? window : globalThis);
