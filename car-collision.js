/*
 * Two-dimensional car-body collision solver.
 *
 * The simulation is top-down. A car hull is convex, in local (x,z) metres:
 *   world = centre + (local.x * left) + (local.z * forward)
 * where left = (cos h, -sin h), forward = (sin h, cos h).
 *
 * Detection: Separating Axis Theorem on all edge normals of both convex hulls.
 * Contact:   centroid of the (clipped) polygon intersection.
 *
 * Impulse, normal n from A to B, contact point c, r = c - centre:
 *   v_rel = (vB + wB x rB) - (vA + wA x rA)
 *   k_n   = 1/mA + 1/mB + (rA x n)^2/I_A + (rB x n)^2/I_B
 *   J_n   = -(1 + e) (v_rel . n) / k_n
 *   J_t   = clamp(-(v_rel . t) / k_t, -mu J_n, +mu J_n)
 *   dvA   = -(J_n n + J_t t)/mA,  domegaA = -((rA x J)/I_A)
 *   dvB   = +(J_n n + J_t t)/mB,  domegaB = +((rB x J)/I_B)
 *
 * Positive yaw is rotation about +Y. In this 2D plane:
 *   point velocity = (vx + omega*rz, vz - omega*rx)
 *   torque about Y  = rz*Jx - rx*Jz
 *
 * The module is intentionally engine-free so the same code can be unit tested
 * with Node and used by the WebView build.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.F1CarCollision = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EPS = 1e-7;

  function cross2(ax, az, bx, bz) { return ax * bz - az * bx; }

  function signedArea(poly) {
    let a = 0;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      a += cross2(p.x, p.z, q.x, q.z);
    }
    return a * 0.5;
  }

  function ensureCCW(poly) {
    if (poly.length > 2 && signedArea(poly) < 0) poly.reverse();
    return poly;
  }

  // Andrew monotone chain. Returns a convex polygon in CCW (x,z) order.
  function convexHull(points) {
    if (!Array.isArray(points) || points.length < 3) return [];
    const sorted = [];
    for (const p of points) {
      if (p && Number.isFinite(p.x) && Number.isFinite(p.z)) sorted.push({ x: p.x, z: p.z });
    }
    if (sorted.length < 3) return [];
    sorted.sort((a, b) => a.x - b.x || a.z - b.z);
    const unique = [];
    for (const p of sorted) {
      const q = unique[unique.length - 1];
      if (!q || q.x !== p.x || q.z !== p.z) unique.push(p);
    }
    if (unique.length < 3) return [];
    const turn = (a, b, c) => cross2(b.x - a.x, b.z - a.z, c.x - b.x, c.z - b.z);
    const lower = [];
    for (const p of unique) {
      while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = unique.length - 1; i >= 0; i--) {
      const p = unique[i];
      while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return ensureCCW(lower.concat(upper));
  }

  function rectangle(halfWidth, halfLength) {
    const hw = Math.max(0.01, Number(halfWidth) || 0.01);
    const hl = Math.max(0.01, Number(halfLength) || 0.01);
    return ensureCCW([
      { x: hw, z: hl }, { x: hw, z: -hl },
      { x: -hw, z: -hl }, { x: -hw, z: hl }
    ]);
  }

  function worldPolygon(localHull, pose) {
    const h = pose.h || 0;
    const co = Math.cos(h), si = Math.sin(h);
    const out = new Array(localHull.length);
    for (let i = 0; i < localHull.length; i++) {
      const p = localHull[i];
      out[i] = { x: pose.x + p.x * co + p.z * si, z: pose.z - p.x * si + p.z * co };
    }
    return out;
  }

  function axesOf(poly, out) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const dx = q.x - p.x, dz = q.z - p.z;
      const len = Math.hypot(dx, dz);
      if (len < EPS) continue;
      out.push({ x: -dz / len, z: dx / len });
    }
    return out;
  }

  function project(poly, axis) {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      const d = p.x * axis.x + p.z * axis.z;
      if (d < min) min = d;
      if (d > max) max = d;
    }
    return { min, max };
  }

  function overlapOnAxis(polyA, polyB, axis) {
    const a = project(polyA, axis), b = project(polyB, axis);
    return Math.min(a.max, b.max) - Math.max(a.min, b.min);
  }

  function clipPolygon(subject, clip) {
    let output = subject;
    for (let i = 0; i < clip.length && output.length; i++) {
      const c1 = clip[i], c2 = clip[(i + 1) % clip.length];
      const ex = c2.x - c1.x, ez = c2.z - c1.z;
      const input = output;
      output = [];
      for (let j = 0; j < input.length; j++) {
        const cur = input[j], prev = input[(j + input.length - 1) % input.length];
        const dPrev = ex * (prev.z - c1.z) - ez * (prev.x - c1.x);
        const dCur = ex * (cur.z - c1.z) - ez * (cur.x - c1.x);
        const prevIn = dPrev >= -EPS, curIn = dCur >= -EPS;
        if (curIn) {
          if (!prevIn) {
            const den = dPrev - dCur;
            const t = Math.abs(den) > EPS ? dPrev / den : 0;
            output.push({ x: prev.x + (cur.x - prev.x) * t, z: prev.z + (cur.z - prev.z) * t });
          }
          output.push({ x: cur.x, z: cur.z });
        } else if (prevIn) {
          const den = dPrev - dCur;
          const t = Math.abs(den) > EPS ? dPrev / den : 0;
          output.push({ x: prev.x + (cur.x - prev.x) * t, z: prev.z + (cur.z - prev.z) * t });
        }
      }
    }
    return output;
  }

  function centroid(poly) {
    if (!poly || !poly.length) return null;
    if (poly.length < 3) {
      let x = 0, z = 0;
      for (const p of poly) { x += p.x; z += p.z; }
      return { x: x / poly.length, z: z / poly.length };
    }
    let a = 0, cx = 0, cz = 0;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const cr = cross2(p.x, p.z, q.x, q.z);
      a += cr;
      cx += (p.x + q.x) * cr;
      cz += (p.z + q.z) * cr;
    }
    if (Math.abs(a) < 1e-8) {
      let x = 0, z = 0;
      for (const p of poly) { x += p.x; z += p.z; }
      return { x: x / poly.length, z: z / poly.length };
    }
    const k = 1 / (3 * a);
    return { x: cx * k, z: cz * k };
  }

  function supportPoint(localHull, pose, axis) {
    const poly = worldPolygon(localHull, pose);
    let best = poly[0], bestDot = -Infinity;
    for (const p of poly) {
      const d = p.x * axis.x + p.z * axis.z;
      if (d > bestDot) { best = p; bestDot = d; }
    }
    return best;
  }

  /**
   * Detect overlap and return the impulse frame:
   *   normal      unit vector from A to B
   *   penetration overlap along the selected normal, in metres
   *   contact     centroid of the overlap polygon
   * options.normal may be the previous contact normal, to stop axis flipping
   * while two cars remain in contact.
   */
  function collide(hullA, poseA, hullB, poseB, options) {
    if (!hullA || !hullB || hullA.length < 3 || hullB.length < 3) return null;
    const polyA = worldPolygon(hullA, poseA);
    const polyB = worldPolygon(hullB, poseB);
    const axes = axesOf(polyA, axesOf(polyB, []));
    let minOverlap = Infinity, bestAxis = null;
    for (const axis of axes) {
      const ov = overlapOnAxis(polyA, polyB, axis);
      if (ov < -1e-6) return null;
      if (ov < minOverlap) {
        minOverlap = ov;
        bestAxis = axis;
      }
    }
    if (!bestAxis) return null;
    const dx = poseB.x - poseA.x, dz = poseB.z - poseA.z;
    let nx = bestAxis.x, nz = bestAxis.z;
    if (nx * dx + nz * dz < 0) { nx = -nx; nz = -nz; }
    let penetration = Math.max(0, minOverlap);

    // Contact-normal hysteresis: if the previous normal still separates the
    // same pair (or only needs a little more correction), keep using it. This
    // prevents the SAT axis jumping between two sides at a corner and making
    // the car chatter.
    const hint = options && options.normal;
    if (hint && Number.isFinite(hint.x) && Number.isFinite(hint.z)) {
      const hl = Math.hypot(hint.x, hint.z);
      if (hl > EPS) {
        let hx = hint.x / hl, hz = hint.z / hl;
        if (hx * dx + hz * dz < 0) { hx = -hx; hz = -hz; }
        const hintOverlap = overlapOnAxis(polyA, polyB, { x: hx, z: hz });
        if (hintOverlap > 0 && hintOverlap <= minOverlap + 0.035) {
          nx = hx; nz = hz;
          penetration = Math.max(0, hintOverlap);
        }
      }
    }

    const n = { x: nx, z: nz };
    let contact = centroid(clipPolygon(polyA, polyB));
    let overlapArea = 0;
    if (contact) {
      const inter = clipPolygon(polyA, polyB);
      overlapArea = Math.abs(signedArea(inter));
    }
    if (!contact || overlapArea < 1e-8) {
      // Degenerate edge-only contact: use the midpoint of the two support points.
      const a = supportPoint(hullA, poseA, n);
      const b = supportPoint(hullB, poseB, { x: -n.x, z: -n.z });
      contact = { x: (a.x + b.x) * 0.5, z: (a.z + b.z) * 0.5 };
    }
    return { normal: n, penetration, contact, overlapArea, minOverlap };
  }

  function crossY(rx, rz, vx, vz) { return rz * vx - rx * vz; }

  /**
   * Solve one contact for two rigid bodies.
   * Body: { x, z, vx, vz, omega, invMass, invInertia }.
   * Returns the impulses and the separate velocity deltas for both bodies.
   */
  function solve(bodyA, bodyB, contact, options) {
    const n = contact.normal, c = contact.contact;
    const rAx = c.x - bodyA.x, rAz = c.z - bodyA.z;
    const rBx = c.x - bodyB.x, rBz = c.z - bodyB.z;
    const vAx = bodyA.vx + bodyA.omega * rAz;
    const vAz = bodyA.vz - bodyA.omega * rAx;
    const vBx = bodyB.vx + bodyB.omega * rBz;
    const vBz = bodyB.vz - bodyB.omega * rBx;
    const vrx = vBx - vAx, vrz = vBz - vAz;
    const vn = vrx * n.x + vrz * n.z;
    const t = { x: -n.z, z: n.x };
    const vt = vrx * t.x + vrz * t.z;
    const rAn = crossY(rAx, rAz, n.x, n.z);
    const rBn = crossY(rBx, rBz, n.x, n.z);
    const rAt = crossY(rAx, rAz, t.x, t.z);
    const rBt = crossY(rBx, rBz, t.x, t.z);
    const e = Math.max(0, Math.min(1, options && options.restitution != null ? options.restitution : 0.15));
    const mu = Math.max(0, options && options.friction != null ? options.friction : 0.5);
    const kNormal = bodyA.invMass + bodyB.invMass
      + rAn * rAn * bodyA.invInertia + rBn * rBn * bodyB.invInertia;
    let jn = 0;
    if (vn < -1e-5 && kNormal > EPS) {
      jn = -(1 + e) * vn / kNormal;
      if (!Number.isFinite(jn) || jn < 0) jn = 0;
    }
    let jt = 0;
    if (jn > 1e-7 && mu > 0) {
      const kTangent = bodyA.invMass + bodyB.invMass
        + rAt * rAt * bodyA.invInertia + rBt * rBt * bodyB.invInertia;
      if (kTangent > EPS) {
        jt = -vt / kTangent;
        const limit = mu * jn;
        jt = Math.max(-limit, Math.min(limit, jt));
      }
    }
    const Jx = n.x * jn + t.x * jt;
    const Jz = n.z * jn + t.z * jt;
    return {
      jn, jt,
      normal: n, tangent: t, tangentSpeed: vt, approachSpeed: Math.max(0, -vn),
      slipSpeed: jn > 0 ? Math.abs(vt) : 0,
      deltaA: {
        x: -Jx * bodyA.invMass,
        z: -Jz * bodyA.invMass,
        omega: -crossY(rAx, rAz, Jx, Jz) * bodyA.invInertia
      },
      deltaB: {
        x: Jx * bodyB.invMass,
        z: Jz * bodyB.invMass,
        omega: crossY(rBx, rBz, Jx, Jz) * bodyB.invInertia
      }
    };
  }

  function positionCorrection(penetration, normal, invMassA, invMassB, slop, percent) {
    const amount = Math.max(0, penetration - (slop == null ? 0.008 : slop)) * (percent == null ? 0.6 : percent);
    const sum = invMassA + invMassB;
    if (amount <= 0 || sum <= EPS) return { a: { x: 0, z: 0 }, b: { x: 0, z: 0 } };
    const aShare = invMassA / sum, bShare = invMassB / sum;
    return {
      a: { x: -normal.x * amount * aShare, z: -normal.z * amount * aShare },
      b: { x: normal.x * amount * bShare, z: normal.z * amount * bShare }
    };
  }

  // Gaussian contact-to-part weights, used for apportioning collision slip
  // work between the four tyres.
  function gaussianWeights(contact, points, sigma) {
    const s = Math.max(0.05, Number(sigma) || 1.2);
    const weights = [];
    let sum = 0;
    for (const p of points) {
      const dx = contact.x - p.x, dz = contact.z - p.z;
      const w = Math.exp(-(dx * dx + dz * dz) / (2 * s * s));
      weights.push(w);
      sum += w;
    }
    if (sum <= EPS) return weights.map(() => 0);
    return weights.map(w => w / sum);
  }

  return {
    EPS, convexHull, rectangle, worldPolygon, collide, solve,
    positionCorrection, gaussianWeights, signedArea, ensureCCW, centroid
  };
});
