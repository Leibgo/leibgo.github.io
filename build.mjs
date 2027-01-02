import {mkdir, readdir, readFile, writeFile, copyFile, cp, rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {marked} from 'marked';
import katex from 'katex';

const stylesheetVersion = createHash('sha256').update(await readFile('assets/site.css')).digest('hex').slice(0, 12);
const readingStylesheetVersion = createHash('sha256').update(await readFile('assets/article-reading.css')).digest('hex').slice(0, 12);
const katexCss = await readFile('node_modules/katex/dist/katex.min.css');
const katexVersion = createHash('sha256').update(katexCss).digest('hex').slice(0, 12);
const timelineVersion = createHash('sha256').update(await readFile('assets/timeline.js')).digest('hex').slice(0, 12);
const lightboxVersion = createHash('sha256').update(await readFile('assets/lightbox.js')).digest('hex').slice(0, 12);
const pitchVersion = createHash('sha256').update(await readFile('assets/pitch.js')).digest('hex').slice(0, 12);
const mermaidJs = await readFile('node_modules/mermaid/dist/mermaid.min.js');
const mermaidVersion = createHash('sha256').update(mermaidJs).digest('hex').slice(0, 12);
const mermaidInitVersion = createHash('sha256').update(await readFile('assets/mermaid-init.js')).digest('hex').slice(0, 12);

const site = JSON.parse(await readFile('site.json', 'utf8'));
const categories = {
  life: {label: '生活记录', description: '随笔、散步和日常观察。'},
  tech: {label: '技术专题', description: '开发实践、问题排查和技术总结。'},
};
const topics = {
  agent: {
    label: 'Agent 架构',
    headline: 'Agent 架构',
    description: '记忆、工具、评测与持续运行：把 Agent 做成可落地的系统。',
    blurb: '记忆分层、工具栈、评测与 always-on 实践。',
  },
  dsh: {
    label: 'DSH',
    headline: 'DSH · Dreaming Memory',
    description: '给 DeepSeek Harness 装上离线长期记忆。先看三维架构，再读插件实现和后台安全闸门。',
    blurb: '记忆系统的三维架构，以及离线整理、中断和熔断。',
    scene: 'dreaming-memory-3d.html',
  },
  'ai-storage': {
    label: 'AI 存储',
    headline: 'AI 存储',
    description: '云原生训练数据链路：FUSE、CSI、Alluxio 缓存与底层对象存储分层。',
    blurb: '从应用读文件到底层持久化，理清 IO 与调度边界。',
    scene: 'fuse-storage-3d.html',
  },
  'deepseek-3fs': {
    label: 'Deepseek 3FS',
    headline: 'Deepseek 3FS',
    description: '从 JuiceFS 过渡到 3FS：先看训练如何取数和单机硬件，再进入 SSD 内部，理解闪存如何保存和改写数据。',
    blurb: '从训练取数、单机硬件到闪存页与垃圾回收。',
  },
};
const sceneFiles = [...new Set(Object.values(topics).map(topic => topic.scene).filter(Boolean))];
const sceneHtmlByFile = Object.fromEntries(await Promise.all(sceneFiles.map(async file => [file, await readFile(file)])));
const sceneVersionByFile = Object.fromEntries(Object.entries(sceneHtmlByFile).map(([file, html]) => [file, createHash('sha256').update(html).digest('hex').slice(0, 12)]));
const nav = [['首页', 'home'], ['技术专题', 'tech'], ['全部文章', 'archive'], ['关于我', 'about']];
const escape = text => String(text).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
// Approximate rendered width in em, used to decide whether a title prefix fits on one line.
const titleWidth = text => [...text].reduce((width, char) =>
  width + (char === ' ' ? .25 : /[Ifijlrt.,:;'|]/.test(char) ? .35 : /[A-Zmw]/.test(char) ? .75 : /[\x21-\x7e]/.test(char) ? .52 : 1), 0);
// Keep title words intact so balanced wrapping breaks at a word, not inside 需要.
const titleSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const titleClosingPunct = /^[、，。？！：；,.!?:;）)」』”’\]]+$/u;
const titleOpeningPunct = /[（(「『“‘\[]$/u;
const titleParticle = new Set([...'的与和把将从到在为了着过给用及或而并']);
const titlePhrases = ['可观测性', '云原生', '大模型', '物理机', '挂载', '链路', '长期记忆', '费用熔断', '会话注入', '混合检索', '挂载进容器'];
const titleTokens = text => {
  const raw = [...titleSegmenter.segment(text)].map(part => part.segment);
  const hyphenated = [];
  for (const segment of raw) {
    const previous = hyphenated.at(-1);
    if (segment === '-' && previous && /[A-Za-z0-9]$/.test(previous)) {
      hyphenated[hyphenated.length - 1] = previous + '-';
      continue;
    }
    if (previous?.endsWith('-') && /^[A-Za-z0-9]/.test(segment)) {
      hyphenated[hyphenated.length - 1] = previous + segment;
      continue;
    }
    hyphenated.push(segment);
  }
  const paired = [];
  for (const segment of hyphenated) {
    const previous = paired.at(-1);
    if (previous && /^[\u3400-\u9fff]$/.test(previous) && /^[\u3400-\u9fff]$/.test(segment) && !titleParticle.has(previous) && !titleParticle.has(segment)) paired[paired.length - 1] = previous + segment;
    else paired.push(segment);
  }
  const phrased = [];
  for (let index = 0; index < paired.length; index += 1) {
    let joined = '';
    let end = index;
    let match = '';
    for (let next = index; next < paired.length && !/^\s+$/.test(paired[next]); next += 1) {
      joined += paired[next];
      if (titlePhrases.includes(joined)) {
        match = joined;
        end = next;
      }
    }
    phrased.push(match || paired[index]);
    index = match ? end : index;
  }
  const tokens = [];
  for (const segment of phrased) {
    if (!tokens.length || /^\s+$/.test(segment)) {
      tokens.push(segment);
      continue;
    }
    if (titleClosingPunct.test(segment)) {
      let index = tokens.length - 1;
      while (index >= 0 && /^\s+$/.test(tokens[index])) index -= 1;
      if (index >= 0) tokens[index] += segment;
      else tokens.push(segment);
      continue;
    }
    if (titleOpeningPunct.test(tokens.at(-1))) {
      tokens[tokens.length - 1] += segment;
      continue;
    }
    if (/^[的了着过为]$/u.test(segment)) {
      let index = tokens.length - 1;
      while (index >= 0 && /^\s+$/.test(tokens[index])) index -= 1;
      if (index >= 0) {
        tokens[index] += segment;
        continue;
      }
    }
    tokens.push(segment);
  }
  return tokens;
};
const renderTitleText = text => titleTokens(text).map(token => /^\s+$/.test(token) ? token : `<span class="title-word">${escape(token)}</span>`).join('');
const formatDate = date => `${date.slice(0, 4)} 年 ${Number(date.slice(5, 7))} 月 ${Number(date.slice(8, 10))} 日`;
// Masthead wordmark: LEIBGO | SHENHUA folds down to LB | SH. Characters flagged
// here survive the fold; everything else retracts right to left on scroll.
const BRAND_MARK = [
  { text: 'LEIBGO', keep: [0, 3] },
  { text: '|', keep: [0], rule: true },
  { text: 'SHENHUA', keep: [0, 1] },
];
const brandLetters = BRAND_MARK.flatMap(part => [...part.text].map((char, i) => ({
  char,
  keep: part.keep.includes(i),
  rule: !!part.rule,
})));
const brandChars = brandLetters.map(({ char, keep, rule }, index) => {
  const start = 10 + (brandLetters.length - 1 - index) * 20;
  const range = keep ? '' : ` style="animation-range: ${start}px ${start + 80}px"`;
  const cls = ['brand-char', index === 0 ? 'brand-lead' : '', rule ? 'brand-rule' : ''].filter(Boolean).join(' ');
  return `<span class="${cls}"${keep ? '' : ' data-drop'}${range}>${escape(char)}</span>`;
}).join('');
const readingMinutes = markdown => {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`|~-]/g, ' ');
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  const words = (text.match(/[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? []).length;
  return Math.max(1, Math.round(cjk / 400 + words / 200));
};
const slugify = text => text.trim().toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, '-')
  .replace(/^-+|-+$/g, '') || 'section';

// Render \(...\) / \[...\] with KaTeX before marked; Markdown would otherwise
// strip the backslashes and leave bare brackets.
function parseMarkdown(source) {
  const codes = [];
  let markdown = source
    .replace(/```[\s\S]*?```/g, block => {
      codes.push(block);
      return `\n\n%%CODE${codes.length - 1}%%\n\n`;
    })
    .replace(/`[^`\n]+`/g, inline => {
      codes.push(inline);
      return `%%CODE${codes.length - 1}%%`;
    });

  const maths = [];
  const stashMath = (tex, displayMode) => {
    const html = katex.renderToString(tex.trim(), {displayMode, throwOnError: false});
    maths.push(html);
    return displayMode ? `\n\n%%MATH${maths.length - 1}%%\n\n` : `%%MATH${maths.length - 1}%%`;
  };
  markdown = markdown
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => stashMath(tex, true))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => stashMath(tex, false))
    .replace(/%%CODE(\d+)%%/g, (_, index) => codes[Number(index)]);

  return marked.parse(markdown)
    .replace(/<p>%%MATH(\d+)%%<\/p>/g, (_, index) => maths[Number(index)])
    .replace(/%%MATH(\d+)%%/g, (_, index) => maths[Number(index)]);
}

// Give body headings stable anchors and turn standalone images into captioned figures.
function enhanceBody(html, title) {
  const usedIds = new Set();
  let figure = 0;
  // The page title already renders the article name: drop a repeated first heading,
  // demote any other body h1 so each page keeps a single h1.
  const withoutLeadingH1 = html.replace(/^<h1>([\s\S]*?)<\/h1>\s*/, (_, inner) => {
    const text = inner.replace(/<[^>]+>/g, '');
    return sameTitle(text, title) ? '' : `<h2>${inner}</h2>`;
  });
  const withFigures = withoutLeadingH1.replace(/<p><img\s+([^>]*?)><\/p>/g, (_, attrs) => {
    figure += 1;
    const alt = attrs.match(/alt="([^"]*)"/)?.[1] ?? '';
    const src = attrs.match(/src="([^"]*)"/)?.[1] ?? '';
    return `<figure><a class="zoom" href="${src}" aria-label="查看大图">${`<img ${attrs}>`}</a><figcaption>图 ${figure}${alt ? ` · ${alt}` : ''}</figcaption></figure>`;
  });
  return withFigures.replace(/<(h2|h3)>([\s\S]*?)<\/\1>/g, (_, tag, inner) => {
    const base = slugify(inner.replace(/<[^>]+>/g, ''));
    let id = base;
    for (let index = 2; usedIds.has(id); index += 1) id = `${base}-${index}`;
    usedIds.add(id);
    const anchor = inner.includes('<a ') ? '' : `<a class="heading-anchor" href="#${id}" aria-label="本节链接">#</a>`;
    return `<${tag} id="${id}">${inner}${anchor}</${tag}>`;
  });
}

// Reading typography for articles. Keep code, math, and heading anchors intact.
function enhanceReadingBody(html) {
  // Preserve KaTeX markup, including its source annotations.
  const math = [];
  let protectedHtml = '';
  let cursor = 0;
  const mathStart = /<span class="katex(?:-display)?">/g;
  let match;
  while ((match = mathStart.exec(html))) {
    if (match.index < cursor) continue;
    const tags = /<\/?span\b[^>]*>/g;
    tags.lastIndex = match.index;
    let depth = 0;
    let tag;
    let end = html.length;
    while ((tag = tags.exec(html))) {
      depth += tag[0].startsWith('</') ? -1 : 1;
      if (depth === 0) {
        end = tags.lastIndex;
        break;
      }
    }
    protectedHtml += html.slice(cursor, match.index) + `<span data-reading-math="${math.length}"></span>`;
    math.push(html.slice(match.index, end));
    cursor = end;
    mathStart.lastIndex = end;
  }
  protectedHtml += html.slice(cursor);
  return enhanceReadingText(protectedHtml).replace(/<span data-reading-math="(\d+)"><\/span>/g, (_, index) => math[Number(index)]);
}

function enhanceReadingText(html) {
  const han = /[\u3400-\u9fff]/;
  let result = html.replace(/(<figure>[\s\S]*?<figcaption>)([\s\S]*?)(<\/figcaption><\/figure>)\s*<p><em>([\s\S]*?)<\/em><\/p>/g,
    (_, start, caption, end, description) =>
      `${start}<span class="figure-title">${caption}</span>\n<span class="figure-description">${description}</span>${end}`);

  result = result.replace(/<table>[\s\S]*?<\/table>/g,
    table => {
      const firstRow = table.match(/<tr>[\s\S]*?<\/tr>/)?.[0] ?? '';
      const columns = (firstRow.match(/<t[hd]\b/g) ?? []).length;
      const cls = columns >= 5 ? 'table-scroll table-scroll-wide' : columns === 2 ? 'table-scroll table-scroll-narrow' : 'table-scroll';
      const style = columns >= 5 ? ` style="--table-min-width: ${columns * 8}rem"` : '';
      return `<div class="${cls}"${style} role="region" aria-label="数据表格" tabindex="0">${table}</div>`;
    });

  result = result.replace(/(<h2 id="附录-术语说明">[\s\S]*?<\/h2>\s*)<ul>/, '$1<ul class="glossary">');
  result = result.replace(/(<h2 id="(?:\d+-)?(?:参考资料|参考文章|参考来源|参考)">[\s\S]*?<\/h2>\s*)<(ol|ul)>/g,
    (_, heading, tag) => `${heading}<${tag} class="references">`);
  result = result.replace(/(<ul class="glossary">)([\s\S]*?)(<\/ul>)/, (_, start, items, end) =>
    start + items.replace(/<li><strong>([\s\S]*?)<\/strong>：([\s\S]*?)<\/li>/g,
      '<li><strong>$1</strong><span>$2</span></li>') + end);

  result = result.replace(/(<h2\b[^>]*>)([\s\S]*?)(<\/h2>)/g, (_, start, inner, end) =>
    start + inner.replace('：', '：<br class="mobile-heading-break">') + end);

  result = result.replace(/<pre>[\s\S]*?<\/pre>|<code>([\s\S]*?)<\/code>/g, (match, inner, offset, source) => {
    if (inner === undefined) return match;
    const classes = [];
    const plain = inner.replace(/&[^;]+;/g, 'x');
    if (plain.length <= 24 && !/\s/.test(plain)) classes.push('code-short');
    if (han.test(source[offset - 1] ?? '')) classes.push('space-before');
    if (han.test(source[offset + match.length] ?? '')) classes.push('space-after');
    return classes.length ? `<code class="${classes.join(' ')}">${inner}</code>` : match;
  });

  return result.split(/(<pre>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>)/g).map((part, index) => {
    if (index % 2 === 1) return part;
    return part
      .replace(/(?:&quot;|")([^"<>\n]*?[\u3400-\u9fff][^"<>\n]*?)(?:&quot;|")/g, '“$1”')
      .replace(/\d+(?:\.\d+)?(?:\s|&nbsp;)?(?:ms|秒|分钟|条|字)(?![A-Za-z])/g,
        value => `<span class="nowrap">${value}</span>`);
  }).join('');
}

const plainText = text => text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
function sameTitle(a, b) {
  const left = plainText(a);
  const right = plainText(b);
  if (!left || !right) return false;
  if (left === right || left.startsWith(right) || right.startsWith(left)) return true;
  if (left.length < 6 || right.length < 6) return false;
  return distance(left, right) <= 2;
}
function distance(a, b) {
  const row = Array.from({length: b.length + 1}, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}


const articles = [];
for (const filename of await readdir('content')) {
  if (!filename.endsWith('.md')) continue;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(filename)) throw Error(`无效的文章文件名 ${filename}`);
  const raw = (await readFile(`content/${filename}`, 'utf8')).replace(/\r\n/g, '\n');
  const match = raw.match(/^---\n([\s\S]+?)\n---\n([\s\S]*)$/);
  if (!match) throw Error(`${filename} 缺少文章信息`);
  const meta = Object.fromEntries(match[1].split('\n').filter(Boolean).map(line => {
    const entry = line.match(/^([a-z]+):\s*(.+)$/);
    if (!entry) throw Error(`${filename} 中的文章信息格式无效`);
    return [entry[1], entry[2].trim()];
  }));
  if (meta.draft === 'true') continue;
  if (!meta.title || !meta.summary || !Object.hasOwn(categories, meta.category) || !/^\d{4}-\d{2}-\d{2}$/.test(meta.date ?? '')) {
    throw Error(`${filename} 需要填写有效的 title、summary、category 和 date`);
  }
  if (meta.topic && (meta.category !== 'tech' || !Object.hasOwn(topics, meta.topic))) {
    throw Error(`${filename} 的技术专题无效：${meta.topic}`);
  }
  const date = new Date(meta.date);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== meta.date) throw Error(`${filename} 的日期无效`);
  if (meta.cover && !/^[a-z0-9-]+\.(?:png|jpe?g|webp|gif)$/i.test(meta.cover)) {
    throw Error(`${filename} 的封面文件名无效`);
  }
  if (meta.demo && meta.demo !== 'true') {
    throw Error(`${filename} 的 demo 只能填写 true`);
  }
  const bodyHtml = enhanceBody(parseMarkdown(match[2]), meta.title);
  articles.push({
    ...meta,
    slug: filename.slice(0, -3),
    body: bodyHtml,
    minutes: readingMinutes(match[2]),
    example: meta.sample === 'true',
    math: bodyHtml.includes('class="katex'),
    mermaid: bodyHtml.includes('language-mermaid'),
  });
}
articles.sort((a, b) => b.date.localeCompare(a.date) || (Number(b.order) || 0) - (Number(a.order) || 0) || a.slug.localeCompare(b.slug));

function page({title, description = site.description, current, root, body, lightbox = false, progress = false, runningHead = '', pitch = false, bleed = false, math = false, mermaid = false, reading = false, demo = ''}) {
  const documentTitle = title ? `${title} · ${site.title}` : site.title;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${escape(description)}">
  <meta name="color-scheme" content="light dark">
  <title>${escape(documentTitle)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;500;600;700&display=swap">
  <link rel="stylesheet" href="${root}assets/site.css?v=${stylesheetVersion}">${reading ? `
  <link rel="stylesheet" href="${root}assets/article-reading.css?v=${readingStylesheetVersion}">` : ''}${math ? `
  <link rel="stylesheet" href="${root}assets/katex/katex.min.css?v=${katexVersion}">` : ''}
  <script type="speculationrules">{"prefetch":[{"where":{"href_matches":"/*"},"eagerness":"moderate"}]}</script>
  <script src="${root}assets/theme.js" defer></script>${pitch ? `
  <script type="module" src="${root}assets/pitch.js?v=${pitchVersion}"></script>` : ''}${lightbox ? `
  <script src="${root}assets/lightbox.js?v=${lightboxVersion}" defer></script>` : ''}${demo ? `
  <script src="${root}assets/${demo}" defer></script>` : ''}${mermaid ? `
  <script src="${root}assets/mermaid.min.js?v=${mermaidVersion}" defer></script>
  <script src="${root}assets/mermaid-init.js?v=${mermaidInitVersion}" defer></script>` : ''}${current === 'about' && site.timeline.length ? `
  <script src="${root}assets/timeline.js?v=${timelineVersion}" defer></script>` : ''}
</head>
<body>${progress ? `
  <div class="read-progress" aria-hidden="true"></div>` : ''}
  <a class="skip" href="#main">跳到正文</a>
  <header class="site-header">
    <div class="shell header-inner">
      <div class="header-brand"><a class="site-brand" href="${root}" aria-label="LEIBGO SHENHUA 首页"><span class="brand-word" aria-hidden="true">${brandChars}</span></a>${runningHead ? `<p class="running-head" aria-hidden="true">${escape(runningHead)}</p>` : ''}</div>
      <nav class="site-nav" id="site-nav" aria-label="主导航">${nav.map(([label, path]) => {
        const href = path === 'home' ? root : `${root}${path}/`;
        const active = current === path ? ' aria-current="page"' : '';
        return `<a href="${href}"${active}>${label}</a>`;
      }).join('')}</nav>
      <div class="header-actions">
        <button id="theme-toggle" class="icon-button" type="button" hidden>☾</button>
        <button id="nav-toggle" class="icon-button nav-toggle" type="button" aria-label="展开导航" aria-controls="site-nav" aria-expanded="false" hidden><span aria-hidden="true">☰</span></button>
      </div>
    </div>
  </header>
  <main id="main" class="${bleed ? 'topic-main' : 'shell'}${current === 'home' ? ' home-main' : ''}">${body}</main>
  <footer class="shell site-footer${current === 'home' ? ' home-footer' : ''}"><a href="${root}">${escape(site.title)}</a><a href="${root}about/">关于我 ↗</a></footer>
</body>
</html>\n`;
}

function topicLink(key, root) {
  return `<a class="category tech" href="${root}tech/${key}/">${topics[key].label}</a>`;
}

function topicCount(key) {
  return articles.filter(post => post.topic === key).length;
}

function topicEntries(root) {
  return Object.entries(topics).map(([key, topic]) => {
    const count = topicCount(key);
    return `<article class="entry topic-entry">
    <div class="entry-meta"><span class="entry-kind">专题</span><span>${count} 篇</span></div>
    <h3 class="entry-title"><a href="${root}tech/${key}/">${escape(topic.headline || topic.label)} <span aria-hidden="true">↗</span></a></h3>
    <p>${escape(topic.blurb || topic.description)}</p>
  </article>`;
  }).join('');
}

function articleList(posts, root) {
  if (!posts.length) return '<p class="muted">这里还没有文章。</p>';
  return `<div class="article-list">${posts.map(post => `<article class="entry">
    <div class="entry-meta"><span class="entry-kind">${categories[post.category].label}</span>${post.topic ? topicLink(post.topic, root) : ''}<time datetime="${post.date}">${post.date.replaceAll('-', '.')}</time>${post.example ? '<span>示例</span>' : ''}</div>
    <h3 class="entry-title"><a href="${root}posts/${post.slug}/">${escape(post.title)} <span aria-hidden="true">↗</span></a></h3>
    <p>${escape(post.summary)}</p>
  </article>`).join('')}</div>`;
}

function topicArticleList(posts, root, {archive = false} = {}) {
  if (!posts.length) return '<p class="muted">这里还没有文章。</p>';
  const tag = archive ? 'h3' : 'h2';
  return `<div class="article-list topic-list">${posts.map(post => {
    const meta = [
      archive ? (post.topic ? topicLink(post.topic, root) : `<span class="entry-kind">${categories[post.category].label}</span>`) : '',
      post.example ? '<span>示例</span>' : '',
    ].filter(Boolean).join('');
    return `<article class="entry">
    <time datetime="${post.date}">${post.date.replaceAll('-', '.')}</time>
    <${tag} class="entry-title"><a href="${root}posts/${post.slug}/">${escape(post.title)}</a></${tag}>${meta ? `\n    <div class="entry-meta">${meta}</div>` : ''}
  </article>`;
  }).join('')}</div>`;
}

const timelineNodes = site.timeline.map((entry, index) => {
  const row = Math.floor(index / 2);
  const column = row % 2 === 0 ? index % 2 : 1 - index % 2;
  return {...entry, row, column, x: 25 + column * 50, y: 20 + row * 40};
});
const timelineWires = timelineNodes.slice(1).map((node, index) => {
  const previous = timelineNodes[index];
  const destination = node.row === previous.row
    ? `H ${node.x === 75 ? 54 : 46}`
    : `V ${node.y - 13}`;
  return `<path d="M ${previous.x} ${previous.y} ${destination}"/>`;
}).join('');

const timeline = site.timeline.length ? `<aside class="life-timeline" aria-labelledby="timeline-title" id="life-timeline">
  <header class="timeline-header"><h2 id="timeline-title">人生流程图</h2><span class="timeline-status">${site.timeline[0].year}–${site.timeline.at(-1).year}</span></header>
  <div class="timeline-graph">
    <svg class="timeline-wires" viewBox="0 0 100 ${Math.ceil(timelineNodes.length / 2) * 40}" preserveAspectRatio="none" aria-hidden="true">
      <defs><marker id="timeline-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto" markerUnits="userSpaceOnUse" viewBox="0 0 7 7"><path d="M1 1L6 3.5L1 6" fill="none" stroke="context-stroke"/></marker></defs>
      ${timelineWires}
    </svg>
    <ol class="timeline-list">${timelineNodes.map(({year, event, row, column}, index) => `<li style="grid-area: ${row + 1} / ${column + 1}"><button class="timeline-node" type="button"${index === 0 ? ' aria-current="step"' : ''}>
      <time datetime="${escape(year)}">${escape(year)}</time><span class="timeline-event">${escape(event)}</span>
    </button></li>`).join('')}</ol>
  </div>
  <div class="timeline-detail" aria-live="polite"><time datetime="${escape(site.timeline[0].year)}">${escape(site.timeline[0].year)}</time><span>${escape(site.timeline[0].event)}</span></div>
  <div class="timeline-controls" hidden>
    <button type="button" data-timeline-prev aria-label="上一个节点">←</button>
    <button type="button" data-timeline-play>播放</button>
    <button type="button" data-timeline-next aria-label="下一个节点">→</button>
    <output class="timeline-count" aria-live="off">1 / ${site.timeline.length}</output>
  </div>
</aside>` : '';

const homeTopics = Object.entries(topics).map(([key, topic], index) => `<a class="topic${key === 'dsh' ? ' is-active' : ''}" href="./tech/${key}/"><div class="topic-heading"><strong>${String(index + 1).padStart(2, '0')}</strong><span>${escape(topic.headline || topic.label)}</span><small>${topicCount(key)} 篇</small></div><div class="more" id="panel${index}"><div><p>${escape(topic.blurb || topic.description)}</p></div></div></a>`).join('');
const homePosts = articles.slice(0, 5).map(post =>
  `<article class="paper"><time datetime="${post.date}">${post.date.replaceAll('-', '.')}</time><a class="headline" href="./posts/${post.slug}/">${escape(post.title)}</a></article>`
).join('');
const homePage = (await readFile('home.html', 'utf8'))
  .replace('<!-- HOME_TOPICS -->', () => homeTopics)
  .replace('<!-- HOME_POSTS -->', () => homePosts);

const pages = new Map([['index.html', homePage]]);
for (const [key, {label, description}] of Object.entries(categories)) {
  const body = key === 'tech'
    ? `<header class="page-heading"><h1>${label}</h1><p>${description}</p></header><section aria-label="专题列表"><div class="article-list">${topicEntries('../')}</div></section>`
    : `<header class="page-heading"><h1>${label}</h1><p>${description}</p></header><section aria-label="文章列表">${articleList(articles.filter(post => post.category === key), '../')}</section>`;
  pages.set(`${key}/index.html`, page({title:label, description, current:key, root:'../', body}));
}
for (const [key, topic] of Object.entries(topics)) {
  const heading = `<header class="page-heading" id="topic-reads"><a class="back" href="../">← 技术专题</a><h1>${escape(topic.headline || topic.label)}</h1><p>${escape(topic.description)}</p></header><section aria-label="文章列表">${topicArticleList(articles.filter(post => post.topic === key), '../../')}</section>`;
  const scene = topic.scene
    ? `<section class="topic-stage" aria-label="${escape(topic.headline || topic.label)} 三维架构"><iframe src="../../assets/${topic.scene}?embed=1&v=${sceneVersionByFile[topic.scene]}" title="${escape(topic.headline || topic.label)}，可拖动旋转，向下滚动阅读文章" loading="eager"></iframe><a class="topic-cue" href="#topic-reads">向下滑动，阅读文章 <span aria-hidden="true">↓</span></a></section><div class="topic-copy">${heading}</div>`
    : heading;
  pages.set(`tech/${key}/index.html`, page({title: topic.headline || topic.label, description: topic.description, root: '../../', body: scene, bleed: Boolean(topic.scene)}));
}
const years = [...new Set(articles.map(post => post.date.slice(0, 4)))];
const archiveSections = years.map(year => `<section class="archive-year"><h2>${year}</h2>${topicArticleList(articles.filter(post => post.date.startsWith(year)), '../', {archive: true})}</section>`).join('');
pages.set('archive/index.html', page({title:'全部文章', current:'archive', root:'../', body:`<header class="page-heading"><h1>全部文章</h1><p>按年份浏览。</p></header>${archiveSections || '<p class="muted">这里还没有文章。</p>'}`}));
pages.set('about/index.html', page({title:'关于我', current:'about', root:'../', body:`<header class="page-heading"><h1>关于我</h1></header><div class="prose"><p>${escape(site.about).replaceAll('\n', '<br>')}</p></div>${timeline}`}));
for (const post of articles) {
  const category = categories[post.category].label;
  const kicker = [
    `<time datetime="${post.date}">${formatDate(post.date)}</time>`,
    `<span>约 ${post.minutes} 分钟</span>`,
  ].filter(Boolean).join('<span aria-hidden="true">·</span>');
  const cover = post.cover
    ? `<figure class="post-cover"><a class="zoom" href="../../assets/${escape(post.cover)}" aria-label="查看大图"><img src="../../assets/${escape(post.cover)}" alt="${escape(post.title)}"></a></figure>`
    : '';
  const back = post.topic
    ? `<a class="back" href="../../tech/${post.topic}/">← ${escape(topics[post.topic].label)}</a>`
    : `<a class="back" href="../../${post.category}/">← ${category}</a>`;
  const reading = true;
  const titleParts = post.title.split('：');
  const [lead, rest] = titleParts;
  const leadWidth = titleWidth(`${lead}：`);
  const isSeries = reading && titleParts.length === 2 && lead === 'dsh-dreaming-memory';
  const isSplit = !isSeries && reading && titleParts.length === 2 && Boolean(lead.trim() && rest.trim()) && leadWidth <= 14;
  const heading = isSeries
    ? `<span class="title-series">${renderTitleText(lead)}</span><span class="title-main">${renderTitleText(rest)}</span>`
    : isSplit
      ? `<span class="title-lead">${renderTitleText(`${lead}：`)}</span><span class="title-rest">${renderTitleText(rest.trim())}</span>`
      : renderTitleText(post.title);
  const headingAttrs = isSplit ? ` class="title-split" style="--title-lead-width: ${(leadWidth + .2).toFixed(2)}"` : '';
  const body = `<article class="post${reading ? ' post-reading' : ''}">${back}<header class="post-head"><p class="post-kicker">${kicker}</p><h1${headingAttrs}>${heading}</h1>${post.hidesummary === 'true' ? '' : `<p class="post-deck">${escape(post.summary)}</p>`}${post.example ? '<p class="example">这是一篇用于展示网站的示例文章。</p>' : ''}</header>${cover}<div class="prose">${reading ? enhanceReadingBody(post.body) : post.body}</div></article>`;
  pages.set(`posts/${post.slug}/index.html`, page({title:post.title, description:post.summary, root:'../../', body, lightbox:true, progress:true, runningHead:post.title, math:post.math, mermaid:post.mermaid, reading, demo: post.demo === 'true' ? `${post.slug}-demo.js` : ''}));
}

// Regenerate article routes so removed posts disappear on the next deploy.
await rm('docs/posts', {recursive: true, force: true});
await mkdir('docs/assets', {recursive: true});
for (const asset of ['site.css', 'theme.js', 'timeline.js', 'lightbox.js', 'pitch.js', 'mermaid-init.js', 'three.module.min.js', 'stadium.jpg', 'stadium-cover.webp', 'stadium-panorama.jpg', 'newsreader-italic-latin.woff2', 'newsreader-OFL.txt', 'article-reading.css']) await copyFile(`assets/${asset}`, `docs/assets/${asset}`);
for (const post of articles) {
  if (post.demo === 'true') await copyFile(`assets/${post.slug}-demo.js`, `docs/assets/${post.slug}-demo.js`);
}
await writeFile('docs/assets/mermaid.min.js', mermaidJs);
await mkdir('docs/assets/katex/fonts', {recursive: true});
await writeFile('docs/assets/katex/katex.min.css', katexCss);
await cp('node_modules/katex/dist/fonts', 'docs/assets/katex/fonts', {recursive: true});
for (const [file, html] of Object.entries(sceneHtmlByFile)) await writeFile(`docs/assets/${file}`, html);
const covers = new Set(articles.map(post => post.cover).filter(Boolean));
// 文内插图：从 markdown 渲染后的 HTML 里抽 ../../assets/xxx
for (const post of articles) {
  const re = /(?:src|href)="(?:\.\.\/)+assets\/([a-z0-9._-]+\.(?:png|jpe?g|webp|gif))"/gi;
  let m;
  while ((m = re.exec(post.body || '')) !== null) covers.add(m[1]);
}
for (const cover of covers) await copyFile(`assets/${cover}`, `docs/assets/${cover}`);
await writeFile('docs/.nojekyll', '');
for (const [path, html] of pages) {
  const directory = path.lastIndexOf('/');
  if (directory >= 0) await mkdir(`docs/${path.slice(0, directory)}`, {recursive: true});
  await writeFile(`docs/${path}`, html);
}
console.log(`已生成 ${pages.size} 个页面，含 ${articles.length} 篇文章。`);
