// What a Word or PowerPoint file says becomes a page, and the file may come from anybody: nothing in it may run.

// DOCX hyperlinks and embedded HTML are document content. Keep formatting,
// while dropping active elements and any resource outside the imported file.
export function sanitize(html) {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  for (const node of parsed.querySelectorAll('script, iframe, object, embed, form, input, button, link, meta, base, style')) node.remove();
  for (const node of parsed.body.querySelectorAll('*')) {
    for (const attr of [...node.attributes]) {
      if (/^on/i.test(attr.name) || ['href', 'srcset', 'action', 'formaction'].includes(attr.name)
        || (attr.name === 'src' && !/^data:image\//i.test(attr.value))) node.removeAttribute(attr.name);
    }
  }
  return parsed.body.innerHTML;
}
