'use strict';

const { Marked, DOMPurify, katex } = window.StudyReaderVendor;

function escapeHTML(value) {
  const span = document.createElement('span');
  span.textContent = value;
  return span.innerHTML.replaceAll('"', '&quot;');
}

const math = (expr, displayMode) => katex.renderToString(expr, {
  displayMode, throwOnError: false, strict: 'ignore', trust: false,
});

const parser = new Marked({
  gfm: true,
  renderer: {
    html({ text }) { return escapeHTML(text); },
    image({ href, text, title }) {
      return `<img data-target="${escapeHTML(href)}" alt="${escapeHTML(text)}"${title ? ` title="${escapeHTML(title)}"` : ''}>`;
    },
  },
  extensions: [
    {
      name: 'studyDisplayMath', level: 'block',
      start(source) { return source.search(/^\s*(?:\$\$|\\\[)/m); },
      tokenizer(source) {
        const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])\s*(?=\n|$)/.exec(source);
        if (match) return { type: 'studyDisplayMath', raw: match[0], expression: match[1] ?? match[2] };
      },
      renderer(token) { return math(token.expression, true); },
    },
    {
      name: 'studyInlineMath', level: 'inline',
      start(source) { return source.search(/\$(?!\$)|\\\(/); },
      tokenizer(source) {
        const match = /^(?:\$(?!\$)([^$\n]+?)\$(?!\d)|\\\(([^\n]+?)\\\))/.exec(source);
        if (match) return { type: 'studyInlineMath', raw: match[0], expression: match[1] ?? match[2] };
      },
      renderer(token) { return math(token.expression, false); },
    },
    {
      name: 'studyWikiLink', level: 'inline',
      start(source) { return source.search(/!?\[\[/); },
      tokenizer(source) {
        const match = /^(!?)\[\[([^\n\]]+)\]\]/.exec(source);
        if (!match) return;
        const [target, text = target] = match[2].split('|', 2);
        return { type: 'studyWikiLink', raw: match[0], image: !!match[1], target, text };
      },
      renderer({ image, target, text }) {
        return image
          ? `<img data-target="${escapeHTML(target)}" data-wiki="true" alt="${escapeHTML(text)}">`
          : `<a href="#" data-target="${escapeHTML(target)}" data-wiki="true">${escapeHTML(text)}</a>`;
      },
    },
  ],
});

function renderMarkdown(parent, text, base, openLink, isCurrent) {
  const fragment = DOMPurify.sanitize(parser.parse(text.replace(/^\uFEFF/, '')), {
    RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'iframe', 'svg', 'script'],
  });
  for (const link of fragment.querySelectorAll('a')) {
    const target = link.dataset.target || link.getAttribute('href');
    link.removeAttribute('href');
    if (!base || !target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) continue;
    link.href = '#';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      openLink(base, target, link.dataset.wiki === 'true');
    });
  }
  const images = [...fragment.querySelectorAll('img')];
  const headings = [...fragment.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  for (const heading of headings) {
    const key = heading.textContent.toLocaleLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    if (key) heading.id = `note-heading-${key}`;
  }
  for (const image of images) image.removeAttribute('src');
  parent.replaceChildren(fragment);
  if (!base || !images.length) return;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const image = entry.target;
      observer.unobserve(image);
      const target = image.dataset.target;
      if (!target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target) || !isCurrent()) continue;
      void readLocalImage(base, target, image.dataset.wiki === 'true')
        .then(({ dataUrl }) => { if (isCurrent() && image.isConnected) image.src = dataUrl; })
        .catch((error) => { if (isCurrent()) image.replaceWith(element('span', `[${image.alt || '图片'} · ${error.message}]`, 'muted')); });
    }
  });
  images.forEach((item) => observer.observe(item));
  return () => observer.disconnect();
}

function noteHeadings(text) {
  return [...text.replace(/^\uFEFF/, '').matchAll(/^(#{1,6})\s+(.+?)\s*#*\s*$/gm)].map((match) => ({
    level: match[1].length,
    title: match[2].replace(/[*_`~]/g, '').trim(),
    key: match[2].replace(/[*_`~]/g, '').toLocaleLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, ''),
  }));
}

function scrollToHeading(anchor) {
  if (!anchor) return;
  const normalize = (value) => value.toLocaleLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-');
  const match = [...$('preview').querySelectorAll('h1,h2,h3,h4,h5,h6')]
    .find((heading) => normalize(heading.textContent) === normalize(anchor) ||
      heading.id === `note-heading-${normalize(anchor)}`);
  match?.scrollIntoView({ block: 'start' });
}
