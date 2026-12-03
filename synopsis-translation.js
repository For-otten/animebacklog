const synopsisTranslation = (() => {
  const endpoint = 'https://tradutor-proxy.dev-vicentini.workers.dev/translate';
  const cacheKey = 'anime_synopsis_translations_v1';
  const rateKey = 'anime_synopsis_translation_rate_v1';
  const cacheMaxBytes = 256 * 1024;
  const cacheMaxEntries = 200;
  const cacheMaxAge = 90 * 24 * 60 * 60 * 1000;
  const maxTextLength = 4000;
  const timeoutMs = 10000;
  const supported = { pt: 'pt-BR', es: 'es', de: 'de', fr: 'fr', ru: 'ru', ja: 'ja', en: 'en' };
  let running = null;
  let rate = { attempts: [], pausedUntil: 0 };

  function targetLanguage() {
    const primary = (navigator.language || 'en').toLowerCase().split(/[-_]/)[0];
    return Object.hasOwn(supported, primary) ? supported[primary] : 'en';
  }

  function readStorage(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // A tradução funciona mesmo quando o navegador restringe o armazenamento.
    }
  }

  function readCache() {
    const entries = readStorage(cacheKey);
    const cutoff = Date.now() - cacheMaxAge;
    return Array.isArray(entries)
      ? entries.filter(entry => typeof entry?.key === 'string' && typeof entry.value === 'string' && entry.saved > cutoff)
      : [];
  }

  function storeTranslation(key, value) {
    if (value.length > maxTextLength * 3) return;
    const entries = readCache().filter(entry => entry.key !== key);
    entries.unshift({ key, value, saved: Date.now() });
    entries.length = Math.min(entries.length, cacheMaxEntries);
    let encoded = JSON.stringify(entries);
    while (encoded.length * 2 > cacheMaxBytes) {
      entries.pop();
      encoded = JSON.stringify(entries);
    }
    writeStorage(cacheKey, encoded);
  }

  async function makeCacheKey(text, title, target) {
    const input = new TextEncoder().encode(JSON.stringify([target, title, text]));
    const digest = await crypto.subtle.digest('SHA-256', input);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function protectTitle(text, title) {
    const trimmed = title.trim();
    const placeholders = new Map();
    if (!trimmed) return { query: text, restore: value => value };

    const escapeRegex = token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = trimmed.split(/\s+/).map(escapeRegex).join('\\s+');
    const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(trimmed);
    const boundary = '[\\p{L}\\p{N}]';
    const matcher = new RegExp(hasCjk ? pattern : `(?<!${boundary})${pattern}(?!${boundary})`, 'giu');
    const tokenMatcher = /[PpＰｐ][HhＨｈ]\s*[-_]?\s*([0-9０-９]+)/gu;
    const reserved = new Set(Array.from(text.matchAll(tokenMatcher), match => match[1].normalize('NFKC')));
    let id = 1001;
    const query = text.replace(matcher, match => {
      while (reserved.has(String(id))) id++;
      placeholders.set(String(id), match);
      return `PH${id++}`;
    });

    function restore(translated) {
      const seen = new Set();
      let invalid = false;
      const result = translated.replace(tokenMatcher, (token, number) => {
        const key = number.normalize('NFKC');
        if (!placeholders.has(key)) {
          if (placeholders.size && !reserved.has(key)) invalid = true;
          return token;
        }
        if (seen.has(key)) invalid = true;
        seen.add(key);
        return placeholders.get(key);
      });
      return !invalid && seen.size === placeholders.size ? result : null;
    }
    return { query, restore };
  }

  function reserveRequest() {
    const now = Date.now();
    const persisted = readStorage(rateKey);
    rate = {
      attempts: [...new Set([...rate.attempts, ...(Array.isArray(persisted?.attempts) ? persisted.attempts : [])])]
        .filter(time => Number.isFinite(time) && time <= now && now - time < 60000).sort((a, b) => a - b),
      pausedUntil: Math.max(rate.pausedUntil, Number(persisted?.pausedUntil) || 0)
    };
    const lastAttempt = rate.attempts.at(-1) || 0;
    if (now < rate.pausedUntil || rate.attempts.length >= 4 || now - lastAttempt < 4500) return false;
    rate.attempts.push(now);
    writeStorage(rateKey, JSON.stringify(rate));
    return true;
  }

  function pauseRequests(minutes, retryAfter) {
    const now = Date.now();
    const date = Number(retryAfter) > 0 ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
    rate.pausedUntil = Math.max(now + minutes * 60000, date || 0);
    writeStorage(rateKey, JSON.stringify(rate));
  }

  async function requestTranslation(text, title, target, key, isCurrent) {
    const attempt = async () => {
      const cached = readCache().find(entry => entry.key === key);
      if (cached) return cached.value;
      const { query, restore } = protectTitle(text, title);
      if (!isCurrent() || !navigator.onLine || query.length > maxTextLength || !reserveRequest()) return null;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          credentials: 'omit',
          body: new URLSearchParams({ q: query, source: 'en', target, format: 'text' }),
          signal: controller.signal
        });
        if (!response.ok) {
          pauseRequests(response.status === 429 ? 5 : response.status >= 500 ? 2 : 15, response.headers.get('Retry-After'));
          return null;
        }
        const value = (await response.json()).translatedText;
        const restored = typeof value === 'string' && value.length <= maxTextLength * 3 ? restore(value.trim()) : null;
        if (restored) storeTranslation(key, restored);
        return restored;
      } catch {
        pauseRequests(2);
        return null;
      } finally {
        clearTimeout(timeout);
      }
    };
    if (navigator.locks) {
      return navigator.locks.request('anime-backlog-synopsis', { ifAvailable: true }, lock => lock ? attempt() : null);
    }
    return attempt();
  }

  async function translate(text, title, target, isCurrent) {
    if (target === 'en' || text.length > maxTextLength || !globalThis.crypto?.subtle) return null;
    try {
      const key = await makeCacheKey(text, title, target);
      const cached = readCache().find(entry => entry.key === key);
      if (cached) return cached.value;
      if (!navigator.onLine || !isCurrent()) return null;

      await new Promise(resolve => setTimeout(resolve, 450));
      if (!isCurrent()) return null;
      if (running?.key === key) return running.promise;
      if (running) return null;

      const promise = requestTranslation(text, title, target, key, isCurrent);
      running = { key, promise };
      try {
        return await promise;
      } finally {
        running = null;
      }
    } catch {
      return null;
    }
  }

  return { targetLanguage, translate };
})();
