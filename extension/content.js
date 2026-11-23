// CareConnect Click-to-Call — turns tel: links and Philippine phone numbers into call buttons
(() => {
  const RE = /(\+63|0)(9\d{2}[\s-]?\d{3}[\s-]?\d{4}|\d{1,2}[\s-]?\d{3,4}[\s-]?\d{4})/g;
  const call = (n, el) => chrome.runtime.sendMessage({ type: 'dial', number: n.replace(/[^0-9+*#]/g, '') }, (r) => {
    if (el) { el.title = r?.ok ? 'Calling via CareConnect…' : (r?.error || 'Failed'); el.style.outline = r?.ok ? '2px solid #16a34a' : '2px solid #dc2626'; setTimeout(() => { el.style.outline = ''; }, 2500); }
  });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="tel:"]');
    if (a) { e.preventDefault(); call(decodeURIComponent(a.getAttribute('href').slice(4)), a); return; }
    const b = e.target.closest('[data-careconnect-number]');
    if (b) { e.preventDefault(); call(b.dataset.careconnectNumber, b); }
  }, true);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement && !/^(SCRIPT|STYLE|TEXTAREA|INPUT|A|BUTTON)$/.test(n.parentElement.tagName) && RE.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
  const nodes = []; while (walker.nextNode() && nodes.length < 500) nodes.push(walker.currentNode);
  for (const node of nodes) {
    RE.lastIndex = 0;
    const frag = document.createDocumentFragment(); let last = 0; let m;
    const text = node.nodeValue;
    while ((m = RE.exec(text))) {
      frag.append(text.slice(last, m.index));
      const s = document.createElement('span'); s.textContent = `📞 ${m[0]}`; s.dataset.careconnectNumber = m[0];
      s.style.cssText = 'cursor:pointer;color:#0e7490;text-decoration:underline dotted'; s.title = 'Call with CareConnect';
      frag.append(s); last = m.index + m[0].length;
    }
    frag.append(text.slice(last));
    node.parentNode.replaceChild(frag, node);
  }
})();
