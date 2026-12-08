// Added to the manual QA copy by build-qa-copy.js. Not part of the live site.
(() => {
  const BLOCK_KEY = 'qa:block-api';
  const API_ORIGIN = 'https://pokeapi.co/';
  const VERSIONS = ['a', 'b', 'c'];
  const build = document.currentScript.dataset.build;
  const requested = new URLSearchParams(window.location.search).get('v');
  const version = VERSIONS.includes(requested) ? requested : 'a';
  const blocked = () => window.sessionStorage.getItem(BLOCK_KEY) === 'on';
  const nativeFetch = window.fetch.bind(window);

  window.fetch = (input, init) => (blocked() && String(input?.url ?? input).startsWith(API_ORIGIN)
    ? Promise.reject(new TypeError('Pokémon data is blocked in this test copy.'))
    : nativeFetch(input, init));

  function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }

  document.addEventListener('DOMContentLoaded', () => {
    const bar = element('nav', '');
    bar.setAttribute('aria-label', 'Test copy controls');
    bar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:12px;padding:10px;border-bottom:3px solid var(--accent);background:var(--surface-raised)';
    bar.append(element('strong', `TEST COPY · Version ${version.toUpperCase()} · build ${build}`));
    for (const name of VERSIONS) {
      const link = element('a', name.toUpperCase());
      link.href = `./?v=${name}`;
      link.setAttribute('aria-label', `Switch to version ${name.toUpperCase()}`);
      if (name === version) link.setAttribute('aria-current', 'page');
      link.style.cssText = `padding:6px 14px;border:1px solid var(--border);border-radius:6px;color:var(--text);text-decoration:${name === version ? 'underline' : 'none'}`;
      bar.append(link);
    }
    const toggle = element('button', '');
    toggle.type = 'button';
    toggle.style.cssText = 'padding:6px 14px;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--text);font:inherit;cursor:pointer';
    const render = () => {
      toggle.textContent = `Block Pokémon data: ${blocked() ? 'ON' : 'OFF'}`;
      toggle.setAttribute('aria-pressed', String(blocked()));
    };
    toggle.addEventListener('click', () => {
      window.sessionStorage.setItem(BLOCK_KEY, blocked() ? 'off' : 'on');
      render();
    });
    render();
    bar.append(toggle);
    document.querySelector('.skip-link').after(bar);
  });
})();
