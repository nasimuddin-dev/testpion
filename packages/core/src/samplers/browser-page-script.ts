/**
 * What the browser step runs inside the page to find things as a person does: a field by its label, a button by its text.
 * It runs in a world of its own (the page's scripts neither see nor change it) and is text, because it is sent to the browser.
 */
export const PAGE_SCRIPT = String.raw`(() => {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const low = (s) => norm(s).toLowerCase();
  const FIELD = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), textarea, select, [contenteditable=""], [contenteditable=true], [role=textbox], [role=combobox], [role=checkbox], [role=switch], [role=radio]';
  const CLICK = 'button, a[href], summary, label, input[type=submit], input[type=button], input[type=reset], input[type=image], input[type=checkbox], input[type=radio], [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=radio], [role=option], [onclick]';
  // the page's document (from inside one of its frames too, as when recording there)
  const top_ = () => { try { return window.top.document || document; } catch { return document; } };
  // the document, every open shadow root in it, and every frame of the same site (another site's is closed to it)
  const roots = (from) => { const out = [from]; for (const e of from.querySelectorAll('*')) { if (e.shadowRoot) out.push(...roots(e.shadowRoot)); if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') { try { if (e.contentDocument) out.push(...roots(e.contentDocument)); } catch { /* another site */ } } } return out; };
  const all = (css) => roots(top_()).flatMap((r) => [...r.querySelectorAll(css)]);
  const frameOf = (e) => { try { const w = e.ownerDocument.defaultView; return w && w !== w.top ? w.frameElement : null; } catch { return null; } };
  const shown = (e) => { const r = e.getBoundingClientRect(), f = frameOf(e); return r.width > 0 && r.height > 0 && (!e.checkVisibility || e.checkVisibility({ visibilityProperty: true })) && (!f || shown(f)); };
  const byIds = (e, ids) => (ids || '').split(/\s+/).map((i) => i && e.getRootNode().getElementById && e.getRootNode().getElementById(i)).filter(Boolean).map((x) => x.innerText || x.textContent).join(' ');
  const fieldNames = (e) => [...[...(e.labels || [])].map((l) => l.innerText || l.textContent), byIds(e, e.getAttribute('aria-labelledby')), e.getAttribute('aria-label'), e.getAttribute('placeholder'), e.getAttribute('name'), e.title].map(norm).filter(Boolean);
  const clickNames = (e) => [e.getAttribute('aria-label'), byIds(e, e.getAttribute('aria-labelledby')), e.innerText, e.matches('input') ? e.value : '', ...[...(e.labels || [])].map((l) => l.innerText), e.title, ...[...e.querySelectorAll('img[alt]')].map((i) => i.alt)].map(norm).filter(Boolean);
  const texts = () => all('*').filter((e) => !/^(HTML|HEAD|TITLE|META|LINK|BODY|SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/.test(e.tagName));
  const isCss = (q) => /^css=/.test(q) || /^[#.\[]/.test(q);
  const pick = (list, names, want) => {
    const w = low(want);
    let part, hidden;
    for (const e of list) {
      const n = names(e).map(low);
      const exact = n.includes(w);
      if (!exact && !n.some((x) => x.includes(w))) continue;
      if (!shown(e)) { hidden = hidden || e; continue; }
      if (exact) return e;
      part = part || e;
    }
    return part || hidden;
  };
  const byText = (want) => {
    const w = low(want);
    let part;
    // the innermost element that holds the text
    for (const e of texts()) {
      if (!shown(e)) continue;
      const t = low(e.innerText);
      if (!t.includes(w) || [...e.children].some((c) => shown(c) && low(c.innerText).includes(w))) continue;
      if (t === w) return e;
      part = part || e;
    }
    return part;
  };
  const find = (q, kind) => {
    if (isCss(q)) { const l = all(q.replace(/^css=/, '')); return l.find(shown) || l[0]; }
    if (/^testid=/.test(q)) { const l = all('[data-testid="' + CSS.escape(q.slice(7)) + '"]'); return l.find(shown) || l[0]; }
    if (/^text=/.test(q)) return byText(q.slice(5));
    if (kind === 'field') return pick(all(FIELD), fieldNames, q);
    if (kind === 'click') return pick(all(CLICK), clickNames, q) || byText(q);
    return byText(q) || pick(all(FIELD), fieldNames, q);
  };
  let el;
  const valueOf = (e, attribute) => attribute ? e.getAttribute(attribute) : e.matches('input[type=checkbox], input[type=radio]') ? e.checked : e.matches('input, textarea, select') ? e.value : norm(e.innerText === undefined ? e.textContent : e.innerText);
  return {
    /** Where to click, once the element is there, shown, enabled, uncovered; otherwise what is in the way. */
    aim(q, kind) {
      el = find(q, kind);
      if (!el) return { missing: 'nothing on the page matches' };
      let at = el;
      // a styled checkbox is often hidden behind its label
      if (!shown(el) && el.labels && el.labels.length && shown(el.labels[0])) at = el.labels[0];
      if (!shown(at)) return { missing: 'it is there but not shown' };
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return { missing: 'it is disabled' };
      at.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = at.getBoundingClientRect(), view = at.ownerDocument.defaultView;
      let x = Math.min(Math.max(r.left + r.width / 2, 1), view.innerWidth - 1), y = Math.min(Math.max(r.top + r.height / 2, 1), view.innerHeight - 1);
      const on = at.getRootNode().elementFromPoint(x, y);
      const label = on && on.closest && on.closest('label');
      if (on && on !== at && !at.contains(on) && !on.contains(at) && !(label && label.control === el)) return { missing: 'it is covered by <' + on.tagName.toLowerCase() + '>' + (norm(on.innerText) ? ' "' + norm(on.innerText).slice(0, 60) + '"' : '') };
      // (in a frame: where that is in the window, and nothing of the page over the frame there)
      for (let f = frameOf(at); f; f = frameOf(f)) {
        const fr = f.getBoundingClientRect(), s = f.ownerDocument.defaultView.getComputedStyle(f);
        x += fr.left + f.clientLeft + parseFloat(s.paddingLeft);
        y += fr.top + f.clientTop + parseFloat(s.paddingTop);
        const over = f.getRootNode().elementFromPoint(x, y);
        if (over !== f) return { missing: 'its frame is covered there' };
      }
      return { x, y, box: [x, y, r.left, r.top, r.width, r.height].join(), checked: el.checked === undefined ? el.getAttribute('aria-checked') === 'true' : el.checked, tag: el.tagName, type: el.type || '', readOnly: !!el.readOnly };
    },
    /** Focus the field and select what is in it; a field that is no text box (a date, a range, a colour) gets the value as it is. */
    ready(value) {
      el.focus();
      if (el.matches('input') && !/^(text|search|url|tel|email|password|number|)$/.test(el.type)) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value === value ? 'set' : 'refused';
      }
      if (el.select && el.matches('input, textarea')) el.select();
      else { const s = el.ownerDocument.getSelection(); s.selectAllChildren(el); }
      return 'type';
    },
    left() { if (el) el.blur(); },
    choose(want) {
      if (el.tagName !== 'SELECT') return { problem: 'it is no list of choices (<select>): click it and then the choice' };
      const w = low(want), o = [...el.options];
      const c = o.find((x) => x.value === want) || o.find((x) => low(x.text) === w) || o.find((x) => low(x.text).includes(w));
      if (!c) return { missing: 'its choices are ' + o.slice(0, 12).map((x) => norm(x.text)).join(', ') };
      el.focus();
      c.selected = true;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return {};
    },
    /** The file field a step names: itself, the one its label is for, or the one inside what is named. */
    fileField(q) {
      let e = find(q, 'field');
      if (!e) return 'nothing on the page matches';
      const file = (x) => x && x.matches && x.matches('input[type=file]');
      if (!file(e)) e = file(e.control) ? e.control : e.querySelector('input[type=file]') || e;
      if (!file(e)) return 'it is no file field (<input type=file>)';
      return e.disabled ? 'it is disabled' : e;
    },
    has(q) { const e = find(q, 'any'); return !!e && shown(e); },
    /** What a step would call this element, checked with the search the step does: its label or text, else a selector. */
    describe(e, kind) {
      const names = kind === 'field' ? fieldNames : clickNames;
      const plain = (n) => n.length <= 60 && !/^(css=|testid=|text=|[#.\[])/.test(n) && n.indexOf('{{') < 0;
      // (a label wrapped around its field holds the field's own texts too: its words alone come first)
      const words = [...(e.labels || [])].map((l) => norm([...l.childNodes].filter((c) => c !== e && !(c.contains && c.contains(e))).map((c) => c.textContent).join(' ')));
      for (const n of [...words, ...names(e)]) if (n && plain(n) && find(n, kind) === e) return n;
      const t = e.getAttribute('data-testid');
      if (t && find('testid=' + t, kind) === e) return 'testid=' + t;
      // (an id a framework made up is another one on the next visit)
      const stable = (i) => !!i && !/\d{3,}|:|^(radix|ember|react|mui|headlessui)/i.test(i);
      if (stable(e.id) && find('#' + CSS.escape(e.id), kind) === e) return '#' + CSS.escape(e.id);
      const path = [];
      for (let n = e; n && n.nodeType === 1; n = n.parentElement) {
        if (n !== e && stable(n.id)) { path.unshift('#' + CSS.escape(n.id)); break; }
        const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
        path.unshift(n.tagName.toLowerCase() + (same.length > 1 ? ':nth-of-type(' + (same.indexOf(n) + 1) + ')' : ''));
      }
      return 'css=' + path.join(' > ');
    },
    names: fieldNames,
    read(r) {
      const list = isCss(r.from) || /^testid=/.test(r.from) ? (/^testid=/.test(r.from) ? all('[data-testid="' + CSS.escape(r.from.slice(7)) + '"]') : all(r.from.replace(/^css=/, ''))) : [find(r.from, 'any')].filter(Boolean);
      if (r.what === 'count') return { value: list.filter(shown).length };
      if (r.what === 'all') return { value: list.filter(shown).slice(0, 1000).map((e) => valueOf(e, r.attribute)) };
      const e = list.find(shown) || list[0];
      return e ? { value: valueOf(e, r.attribute) } : { missing: 'nothing on the page matches' };
    },
    page: () => ({ url: location.href, title: document.title, text: [document.body, ...roots(document).slice(1).flatMap((r) => [...r.children])].filter((e) => e && !/^(SCRIPT|STYLE)$/.test(e.tagName)).map((e) => e.innerText || '').filter((t) => t.trim()).join('\n').slice(0, 200000) }),
    /** What there is, for the message when something was not found. */
    offer(kind) {
      const names = kind === 'field' ? fieldNames : clickNames;
      return [...new Set(all(kind === 'field' ? FIELD : CLICK).filter((e) => shown(e) && (kind === 'field' || e.tagName !== 'LABEL')).map((e) => names(e)[0]).filter(Boolean).map((n) => n.slice(0, 40)))].slice(0, 12);
    },
  };
})()`;
