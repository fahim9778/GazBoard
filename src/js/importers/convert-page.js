// The page behind convert.html: a hidden window that turns a Word or PowerPoint file into sheets when neither
// Office nor LibreOffice is there to do it. A file of its own, so that the page's rules can refuse any script inside the page.
import { pptxToSlides } from './pptx.js';
import { sanitize } from './clean.js';

const q = new URLSearchParams(location.search);
const token = q.get('token');
const kind = q.get('kind');
const file = q.get('file');

const fail = (e) => window.board.convertError({ token, message: (e && e.message) || String(e) });

async function waitForAssets() {
  if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch {} }
  const imgs = [...document.images].filter((i) => !i.complete);
  await Promise.all(imgs.map((i) => new Promise((res) => { i.onload = i.onerror = res; })));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

try {
  const buf = await window.board.readFile(file);

  if (kind === 'word') {
    const res = await window.mammoth.convertToHtml(
      { arrayBuffer: buf },
      {
        convertImage: window.mammoth.images.imgElement((image) =>
          image.read('base64').then((b64) => ({ src: `data:${image.contentType};base64,${b64}` }))
        )
      }
    );
    document.getElementById('root').innerHTML = `<div class="doc">${sanitize(res.value) || '<p><em>(empty document)</em></p>'}</div>`;
    const st = document.createElement('style');
    st.textContent = '@page { size: A4; margin: 0; }';
    document.head.appendChild(st);
    await waitForAssets();
    window.board.convertReady({ token, widthMm: 210, heightMm: 297 });
  } else {
    const { widthPx, heightPx, slides } = await pptxToSlides(buf, { finalLook: q.get('finalLook') !== '0' });
    const root = document.getElementById('root');
    root.innerHTML = sanitize(slides.join(''));
    // A slide that is exactly page-height rounds up into a second sheet, so
    // trim a hair and pin the paper size explicitly.
    for (const el of root.querySelectorAll('.slide')) {
      el.style.width = widthPx + 'px';
      el.style.height = (heightPx - 1) + 'px';
    }
    const st = document.createElement('style');
    st.textContent = `@page { size: ${widthPx / 96}in ${heightPx / 96}in; margin: 0; }`;
    document.head.appendChild(st);
    await waitForAssets();
    window.board.convertReady({ token, widthMm: (widthPx / 96) * 25.4, heightMm: (heightPx / 96) * 25.4 });
  }
} catch (e) {
  fail(e);
}
