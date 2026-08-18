// 命中率统计：只解析 COMBINED TRANSCRIPT 段，双语电文都认，按事件去重（t+内容）
const fs = require('fs');
const txt = fs.readFileSync(process.argv[2], 'utf8');
const sec = txt.split('COMBINED TRANSCRIPT')[1] || txt;
const seen = new Set();
const launch = {}, end = {};
const key = (l) => { const m = l.match(/T\+(\d+:\d+)/); return (m ? m[1] : '') + l.replace(/^\S+\s+\S+\s+/, ''); };
for (const l of sec.split('\n')) {
  const k = key(l);
  let m = l.match(/RIPPLE (.+?) ×(\d+)/) || l.match(/\/\/ (.+?)齐射(\d+)枚/);
  if (m && /LAUNCH/.test(l)) {
    if (seen.has('L' + k)) continue; seen.add('L' + k);
    const n = m[1].replace(/ \[.*/, '').trim(); launch[n] = (launch[n] || 0) + +m[2]; continue;
  }
  m = l.match(/IMPACT \/\/ (.+?)\s*$/) || l.match(/中弹 \/\/ (.+?)战斗部命中/);
  if (m && /DAMAGE/.test(l)) {
    if (seen.has('H' + k)) continue; seen.add('H' + k);
    end[m[1].trim() + ' :: 命中'] = (end[m[1].trim() + ' :: 命中'] || 0) + 1; continue;
  }
  m = l.match(/PROX DETONATION \/\/ (.+?)\s*$/) || l.match(/近炸 \/\/ (.+?)战斗部/);
  if (m && /DAMAGE/.test(l)) {
    if (seen.has('P' + k)) continue; seen.add('P' + k);
    end[m[1].trim() + ' :: 近炸'] = (end[m[1].trim() + ' :: 近炸'] || 0) + 1; continue;
  }
  m = l.match(/GUIDE \/\/ (.+?) \/\/ (OVERSHOT|TIMEOUT|TARGET GONE|IMPACT-PLANET|INTERCEPT MISS)/);
  if (m) {
    if (seen.has('E' + k)) continue; seen.add('E' + k);
    const kk = m[1].trim() + ' :: ' + m[2];
    end[kk] = (end[kk] || 0) + 1; continue;
  }
  m = l.match(/INTERCEPT CONFIRMED \/\/ (.+?)\s*$/) || l.match(/拦截确认 \/\/ (.+?)命中来袭弹药/);
  if (m) {
    if (seen.has('K' + k)) continue; seen.add('K' + k);
    end[m[1].trim() + ' :: 拦截成功'] = (end[m[1].trim() + ' :: 拦截成功'] || 0) + 1;
  }
}
// 名称归并：BLU/RED 双名 → 弹种
const ALIAS = { 'Mk.50 "Leviathan"': '鱼雷', '玄冥-2': '鱼雷', 'AGM-91 "Shrike"': '轻反舰', '雨燕-7': '轻反舰', 'AGM-77 "Pike"': '重反舰', '长缨-4': '重反舰', 'CIM-9 "Sentinel"': '拦截弹', '坚壁-5': '拦截弹' };
const norm = (n) => ALIAS[n] || ALIAS[n.split(' // ').pop()] || n;
const L2 = {}, E2 = {};
for (const k in launch) { const a = norm(k); L2[a] = (L2[a] || 0) + launch[k]; }
for (const k in end) { const [n, r] = k.split(' :: '); const a = norm(n) + ' :: ' + r; E2[a] = (E2[a] || 0) + end[k]; }
console.log('发射数:'); for (const k in L2) console.log('  ', k, L2[k]);
console.log('结局:'); for (const k of Object.keys(E2).sort()) console.log('  ', k, E2[k]);
console.log('命中率（命中/发射，其余=超时/脱靶/被拦/在飞）:');
for (const k in L2) {
  const hit = E2[k + ' :: 命中'] || 0;
  console.log(`   ${k}: ${hit}/${L2[k]} = ${(100 * hit / L2[k]).toFixed(0)}%`);
}
