const stepEl = document.getElementById('nand-step');
const blocksEl = document.getElementById('nand-blocks');
const statsEl = document.getElementById('nand-stats');
const backBtn = document.getElementById('nand-back');
const nextBtn = document.getElementById('nand-next');
const resetBtn = document.getElementById('nand-reset');

if (stepEl && blocksEl && statsEl && backBtn && nextBtn && resetBtn) {
  let index = 0;
  const states = [
    ['初始状态，X 存放四条样本，Y 已擦除。', 'ABCD', '----', 0, 0],
    ['覆盖 A，把新版本 A′ 写到 Y0，X0 失效。', 'aBCD', 'A---', 16, 16],
    ['覆盖 B，把新版本 B′ 写到 Y1，X1 失效。', 'abCD', 'AB--', 32, 32],
    ['搬走 C，先保存在 Y2，再让 X2 失效。', 'abcD', 'ABC-', 32, 48],
    ['搬走 D，更新映射。X 已经没有有效页，但还不能直接重写。', 'abcd', 'ABCD', 32, 64],
    ['擦除 X，释放四页。回收前有两页可写，净增两页。', '----', 'ABCD', 32, 64],
  ];

  const renderBlock = (label, cells, rewritten) => {
    const pages = Array.from(cells, (value, page) => {
      const free = value === '-';
      const stale = !free && value !== value.toUpperCase();
      const text = free ? '空' : `${value.toUpperCase()}${rewritten && page < 2 ? '′' : ''}`;
      const state = free ? '可写' : stale ? '失效' : '有效';
      const kind = free ? 'is-free' : stale ? 'is-stale' : 'is-valid';
      return `<div class="nand-page ${kind}">${text}<small>${state}</small></div>`;
    }).join('');
    return `<div class="nand-row"><b>块 ${label}</b>${pages}</div>`;
  };

  const show = () => {
    const [desc, x, y, host, nand] = states[index];
    const freePages = (x + y).split('-').length - 1;
    stepEl.textContent = `${index + 1} / 6　${desc}`;
    blocksEl.innerHTML = renderBlock('X', x, false) + renderBlock('Y', y, true);
    statsEl.textContent = `可写 ${freePages} 页　·　主机写入 ${host} KiB　·　闪存编程 ${nand} KiB${host ? `　·　WAF ${nand / host}` : ''}`;
    backBtn.disabled = index === 0;
    nextBtn.disabled = index === states.length - 1;
  };

  backBtn.addEventListener('click', () => {
    if (index > 0) index -= 1;
    show();
  });
  nextBtn.addEventListener('click', () => {
    if (index < states.length - 1) index += 1;
    show();
  });
  resetBtn.addEventListener('click', () => {
    index = 0;
    show();
  });
  show();
}
