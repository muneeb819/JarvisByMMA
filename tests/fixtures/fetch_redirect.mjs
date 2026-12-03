// Test-only preload script loaded via NODE_OPTIONS="--import ..."
// Redirects outbound OpenAI & Anthropic HTTPS calls to the local Python mock LLM server
// without modifying any application source code.

const mockBase = process.env.MOCK_LLM_BASE_URL;
if (mockBase) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let targetUrl = rawUrl;

    if (rawUrl.startsWith('https://api.openai.com')) {
      targetUrl = `${mockBase}/openai${rawUrl.slice('https://api.openai.com'.length)}`;
    } else if (rawUrl.startsWith('https://api.anthropic.com')) {
      targetUrl = `${mockBase}/anthropic${rawUrl.slice('https://api.anthropic.com'.length)}`;
    }

    return originalFetch(targetUrl, init);
  };
}
