// graybox/physics.js — 轨道力学核心（v0.0.1）
// 规则见 doc/development/rules_v0.0.1.md
// 单一天体二体问题；滑行=圆锥曲线解析外推（Stumpff 通用变量），禁数值积分；
// 拦截/交会 = Lambert 通用变量解法（对 z 二分，稳健优先）。

export const V = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ],
  norm: (a) => Math.hypot(a[0], a[1], a[2]),
  hat: (a) => {
    const n = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / n, a[1] / n, a[2] / n];
  },
};

// Stumpff C(z), S(z)
export function stumpff(z) {
  if (z > 1e-6) {
    const s = Math.sqrt(z);
    return [(1 - Math.cos(s)) / z, (s - Math.sin(s)) / (s * z)];
  } else if (z < -1e-6) {
    const s = Math.sqrt(-z);
    return [(Math.cosh(s) - 1) / -z, (Math.sinh(s) - s) / (s * -z)];
  }
  return [0.5 - z / 24 + (z * z) / 720, 1 / 6 - z / 120 + (z * z) / 5040];
}

// 圆锥曲线外推：从 (r0,v0) 在 t0 时刻的状态推到 t0+dt
export function keplerProp(r0, v0, mu, dt) {
  if (Math.abs(dt) < 1e-9) return { r: [...r0], v: [...v0] };
  const r0n = V.norm(r0);
  const rv0 = V.dot(r0, v0);
  const v02 = V.dot(v0, v0);
  const sqMu = Math.sqrt(mu);
  const alpha = 2 / r0n - v02 / mu; // 1/a
  let chi;
  if (alpha > 1e-6) {
    chi = (sqMu * dt * alpha) || 1e-3;
  } else {
    // 双曲线/抛物线初值猜测
    const a = 1 / alpha;
    const num = (-2 * mu * alpha * dt) / (rv0 + Math.sign(dt) * Math.sqrt(-mu * a) * (1 - r0n * alpha));
    chi = Math.sign(dt) * Math.sqrt(-a) * Math.log(Math.abs(num) + 1.8);
    if (!isFinite(chi)) chi = sqMu * dt * Math.abs(alpha);
  }
  let z, C, S, F, dF, r_n = r0n;
  for (let i = 0; i < 80; i++) {
    z = alpha * chi * chi;
    [C, S] = stumpff(z);
    F =
      (rv0 / sqMu) * chi * chi * C +
      (1 - alpha * r0n) * chi * chi * chi * S +
      r0n * chi -
      sqMu * dt;
    dF =
      (rv0 / sqMu) * chi * (1 - z * S) +
      (1 - alpha * r0n) * chi * chi * C +
      r0n;
    const d = F / dF;
    chi -= d;
    if (Math.abs(d) < 1e-10) break;
  }
  z = alpha * chi * chi;
  [C, S] = stumpff(z);
  const f = 1 - (chi * chi * C) / r0n;
  const g = dt - (chi * chi * chi * S) / sqMu;
  const r = V.add(V.scale(r0, f), V.scale(v0, g));
  const rn = V.norm(r);
  const fdot = (sqMu / (rn * r0n)) * chi * (z * S - 1);
  const gdot = 1 - (chi * chi * C) / rn;
  const v = V.add(V.scale(r0, fdot), V.scale(v0, gdot));
  return { r, v };
}

// Lambert 解算：从 r1 到 r2，飞行时间 tof。默认顺行短程。
// 返回 { v1, v2 } — 出发速度与到达速度。
export function lambert(mu, r1, r2, tof, { retrograde = false, longWay = false } = {}) {
  const r1n = V.norm(r1);
  const r2n = V.norm(r2);
  let cosD = V.dot(r1, r2) / (r1n * r2n);
  cosD = Math.min(1, Math.max(-1, cosD));
  const sinMag = V.norm(V.cross(r1, r2)) / (r1n * r2n);
  let sinD = sinMag;
  if (retrograde) sinD = -sinD;
  if (longWay) sinD = -sinD;
  // 180° 转移退化兜底：让 r2 绕轨道面法线（取 z 轴）微转，保持转移面在原平面内
  let r2u = r2;
  if (sinMag < 1e-8) {
    const eps = 1e-6;
    const c = Math.cos(eps), s = -Math.sin(eps) * (longWay ? -1 : 1);
    r2u = [r2[0] * c - r2[1] * s, r2[0] * s + r2[1] * c, r2[2]];
    sinD = eps * (retrograde ? -1 : 1) * (longWay ? -1 : 1);
    cosD = V.dot(r1, r2u) / (r1n * r2n);
    cosD = Math.min(1, Math.max(-1, cosD));
  }
  const A = sinD * Math.sqrt((r1n * r2n) / (1 - cosD));
  if (Math.abs(A) < 1e-12) return null;

  const sqMu = Math.sqrt(mu);
  const tofAt = (z) => {
    const [C, S] = stumpff(z);
    if (C <= 1e-12) return { t: Infinity, y: -1 }; // 整圈奇点
    const y = r1n + r2n + (A * (z * S - 1)) / Math.sqrt(C);
    if (y < 0) return { t: -1, y };
    const x = Math.sqrt(y / C);
    const t = (x * x * x * S + A * Math.sqrt(y)) / sqMu;
    return { t: isFinite(t) ? t : Infinity, y };
  };

  // 二分区间：zLow 取双曲线侧，zHigh 取椭圆侧（上限不足一圈，避开奇点）
  let zLow = -4 * Math.PI * Math.PI;
  let zHigh = 4 * Math.PI * Math.PI * (1 - 1e-9);
  let guard = 0;
  while (tofAt(zHigh).t < tof && guard++ < 40) {
    zLow = zHigh;
    zHigh *= 2;
    if (zHigh > 1e6) return null;
  }
  let tL = tofAt(zLow).t;
  while (tL > tof && tL !== -1 && guard++ < 40) {
    zHigh = zLow;
    zLow *= 2;
    if (zLow < -1e6) return null;
    tL = tofAt(zLow).t;
  }
  let y = -1, z = 0;
  for (let i = 0; i < 60; i++) {
    z = (zLow + zHigh) / 2;
    const { t, y: yy } = tofAt(z);
    if (t === -1 || t > tof) zHigh = z;
    else zLow = z;
    y = yy;
    if (t !== -1 && Math.abs(t - tof) < 1e-7 * Math.max(1, tof)) break;
  }
  if (y < 0) return null;
  const f = 1 - y / r1n;
  const g = A * Math.sqrt(y / mu);
  const gdot = 1 - y / r2n;
  if (Math.abs(g) < 1e-9) return null;
  const v1 = V.scale(V.sub(r2u, V.scale(r1, f)), 1 / g);
  const v2 = V.scale(V.sub(V.scale(r2u, gdot), r1), 1 / g);
  return { v1, v2 };
}

// 轨道六根数（显示用）：返回 { a, e, inc, period, apo, peri }
export function elements(r, v, mu) {
  const rn = V.norm(r);
  const v2 = V.dot(v, v);
  const h = V.cross(r, v);
  const hn = V.norm(h);
  const energy = v2 / 2 - mu / rn;
  const a = -mu / (2 * energy);
  const eVec = V.sub(V.scale(V.cross(v, h), 1 / mu), V.hat(r));
  const e = V.norm(eVec);
  const inc = (Math.acos(Math.min(1, Math.max(-1, h[2] / hn))) * 180) / Math.PI;
  const period = energy < 0 ? 2 * Math.PI * Math.sqrt(Math.abs(a) ** 3 / mu) : Infinity;
  return { a, e, inc, period, apo: a * (1 + e), peri: a * (1 - e), energy };
}

// 顺行圆轨道初态：半径 r、相位角 ph（弧度）、倾角 inc（度）
export function circularState(mu, r, ph, incDeg = 0) {
  const vc = Math.sqrt(mu / r);
  const inc = (incDeg * Math.PI) / 180;
  const pos = [r * Math.cos(ph), r * Math.sin(ph), 0];
  const vel = [-vc * Math.sin(ph), vc * Math.cos(ph), 0];
  if (incDeg !== 0) {
    // 绕 x 轴旋转
    const c = Math.cos(inc), s = Math.sin(inc);
    const rot = ([x, y, z]) => [x, y * c - z * s, y * s + z * c];
    return { r: rot(pos), v: rot(vel) };
  }
  return { r: pos, v: vel };
}

// 由近/远拱点和倾角构造椭圆轨道初态（默认从近拱点出发，startAt='apo' 从远拱点出发）
export function ellipseFromApsides(mu, peri, apo, ph, incDeg = 0, startAt = "peri") {
  const a = (peri + apo) / 2;
  const r0 = startAt === "apo" ? apo : peri;
  const v0 = Math.sqrt(mu * (2 / r0 - 1 / a));
  const ph0 = startAt === "apo" ? ph + Math.PI : ph;
  const pos = [r0 * Math.cos(ph0), r0 * Math.sin(ph0), 0];
  const vel = [-v0 * Math.sin(ph0), v0 * Math.cos(ph0), 0];
  if (incDeg !== 0) {
    const inc = (incDeg * Math.PI) / 180;
    const c = Math.cos(inc), s = Math.sin(inc);
    const rot = ([x, y, z]) => [x, y * c - z * s, y * s + z * c];
    return { r: rot(pos), v: rot(vel) };
  }
  return { r: pos, v: vel };
}

export function fmtT(t) {
  const s = Math.max(0, Math.floor(t));
  return `T+${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
