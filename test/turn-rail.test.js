const assert = require('assert');
const fs = require('fs');
const path = require('path');

// The turn rail's tick ladder (TERM-48, user 2026-11-20 「以高度1/2为基线，5px
// 纵向等距显示」): ticks mark QUESTIONS, not scroll positions. The old
// (row / bufferLength) * 100% map bunched every late question into the last
// screen of the strip and read as noise. The ladder hangs off the half-height
// baseline, equally spaced, shrinking only when it would outgrow the strip.
const RAIL = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'turn-rail.js'), 'utf8');

function methodSrc(src, name) {
  const m = new RegExp(`\\n\\s+(static\\s+)?${name}\\s*\\([^)]*\\)\\s*\\{`).exec(src);
  assert.ok(m, `${name} is gone — this guard is measuring nothing`);
  let i = m.index + m[0].length;
  let depth = 1;
  while (depth && i < src.length) {
    const c = src[i++];
    if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  return src.slice(m.index, i).trim();
}

describe('turn rail ladder (TERM-48, user 2026-11-20)', function () {
  const tickTop = (i, n, railH) => {
    const vm = require('vm');
    // `static` cannot live in an object literal; strip the modifier.
    const body = methodSrc(RAIL, 'tickTop').replace(/\bstatic\s+/, '');
    const obj = vm.runInNewContext(`({ ${body} })`);
    return obj.tickTop(i, n, railH);
  };

  it('a lone tick sits centered on the half-height baseline', function () {
    assert.strictEqual(tickTop(0, 1, 0), 'calc(50% - 2.5px)');
  });

  it('ticks are equidistant at 5px, the ladder centered on 50%', function () {
    assert.strictEqual(tickTop(0, 3, 0), 'calc(50% - 7.5px)');
    assert.strictEqual(tickTop(1, 3, 0), 'calc(50% - 2.5px)');
    assert.strictEqual(tickTop(2, 3, 0), 'calc(50% + 2.5px)');
  });

  it('the pitch shrinks when the ladder would outgrow the rail', function () {
    // 40 ticks in a 100px rail: pitch 2.5px, outermost top at 50% - 50px.
    assert.strictEqual(tickTop(0, 40, 100), 'calc(50% - 50px)');
    assert.strictEqual(tickTop(39, 40, 100), 'calc(50% + 47.5px)');
  });

  it('refresh and reposition both place ticks through tickTop', function () {
    const code = (s) => s.replace(/^\s*\/\/.*$/gm, '');
    assert.match(code(methodSrc(RAIL, 'refresh')), /tickTop\(/);
    assert.match(code(methodSrc(RAIL, 'reposition')), /tickTop\(/);
    // …and the proportional formula is gone.
    assert.ok(!/\(m\.row \/ total\) \* 100/.test(code(RAIL)), 'the scroll-proportional map must be gone');
  });
});
