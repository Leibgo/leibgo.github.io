const blocks = [...document.querySelectorAll('pre > code.language-mermaid')];
if (blocks.length && window.mermaid) {
  const figures = [];
  const darkTheme = () => {
    const mode = document.documentElement.dataset.theme;
    if (mode) return mode === 'dark';
    return matchMedia('(prefers-color-scheme: dark)').matches;
  };
  const renderAll = async () => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: darkTheme() ? 'dark' : 'neutral',
      flowchart: {htmlLabels: true, curve: 'basis', padding: 16, nodeSpacing: 36, rankSpacing: 42},
      themeVariables: {fontSize: '15px'},
    });
    for (const [index, figure] of figures.entries()) {
      try {
        const {svg} = await mermaid.render(`mermaid-${index + 1}-${Date.now()}`, figure.dataset.source);
        const host = figure.querySelector('.mermaid');
        host.innerHTML = svg;
        const diagram = host.querySelector('svg');
        const box = diagram?.viewBox?.baseVal;
        if (diagram && box?.width) {
          diagram.removeAttribute('width');
          diagram.style.width = `${Math.ceil(box.width)}px`;
          diagram.style.maxWidth = 'none';
          diagram.style.height = 'auto';
        }
      } catch {
        figure.replaceWith(figure.fallback);
      }
    }
  };

  for (const code of blocks) {
    const pre = code.parentElement;
    const figure = document.createElement('figure');
    figure.className = 'mermaid-figure';
    figure.dataset.source = code.textContent;
    figure.fallback = pre;
    const host = document.createElement('div');
    host.className = 'mermaid';
    figure.append(host);
    pre.replaceWith(figure);
    figures.push(figure);
  }

  renderAll();
  new MutationObserver(() => { renderAll(); }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
}
