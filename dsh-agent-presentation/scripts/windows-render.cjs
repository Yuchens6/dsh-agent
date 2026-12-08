const { access, mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { resolve, join, dirname } = require("node:path");
const PptxGenJS = require("pptxgenjs");

// Never give a user-authored slide a file: origin. The only document is fulfilled
// from memory, with policy headers under host control and Chromium's sandbox enabled.
const origin = "https://slide.invalid/";
const policy = "sandbox allow-same-origin; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

async function loadSlide(page, html, width) {
  const context = page.context();
  let delivered = false;
  await context.route("**/*", route => {
    if (!delivered && route.request().url() === origin && route.request().isNavigationRequest()) {
      delivered = true;
      return route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "Content-Security-Policy": policy }, body: html });
    }
    return route.abort();
  });
  await page.goto(origin);
  const valid = await page.evaluate(() => {
    const tags = new Set("html head meta title style body main section article header footer div p span h1 h2 h3 h4 h5 h6 br strong em b i u s sub sup small ol ul li table thead tbody tfoot tr td th colgroup col".split(" "));
    const attrs = new Set("class id style lang dir colspan rowspan start".split(" "));
    const nodes = document.querySelectorAll("*");
    return nodes.length <= 2048 && [...nodes].every(el => {
      if (el.localName === "meta") return el.attributes.length === 1 && el.getAttribute("charset")?.toLowerCase() === "utf-8";
      const box = el.getBoundingClientRect();
      const shadow = getComputedStyle(el).boxShadow.match(/-?[\d.]+px/g) || [];
      return box.width <= 2560 && box.height <= 1440 && shadow.every(n => Math.abs(parseFloat(n)) <= 128) &&
        el.namespaceURI === "http://www.w3.org/1999/xhtml" && tags.has(el.localName) && [...el.attributes].every(a => attrs.has(a.name));
    });
  });
  if (!valid) throw new Error("Slide requires static HTML");
  await page.evaluate(width => {
    const style = document.createElement("style");
    style.textContent = `:where(body){margin:0;width:${width}px;height:720px}`;
    document.head.prepend(style);
  }, width);
}

function windowsRenderer(runtime, review) {
  const { chromium } = require(join(runtime, "package"));
  const converter = require(join(runtime, "converter.cjs"));
  const candidates = [
    process.env.PPTAGENT_BROWSER,
    join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
    join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
  ].filter(Boolean);
  async function browserPath() {
    for (const path of candidates) {
      try { await access(path); return path; } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    throw new Error("Install Edge or Chrome, or set PPTAGENT_BROWSER");
  }
  async function render(input, signal) {
    signal.throwIfAborted();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SYSTEMROOT|WINDIR|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(key)));
    const browser = await chromium.launch({ executablePath: await browserPath(), chromiumSandbox: true, env });
    const close = () => { void browser.close().catch(() => {}); };
    signal.addEventListener("abort", close, { once: true });
    let dir;
    try {
      signal.throwIfAborted();
      dir = await mkdtemp(join(tmpdir(), "dsh-pptagent-"));
      const deck = new PptxGenJS();
      const width = input.input.aspectRatio === "16:9" ? 1280 : 960;
      deck.defineLayout({ name: "slide", width: width / 96, height: 7.5 });
      deck.layout = "slide";
      for (const [index, html] of input.html.entries()) {
        signal.throwIfAborted();
        const context = await browser.newContext({ viewport: { width, height: 720 }, javaScriptEnabled: false,
          acceptDownloads: false, serviceWorkers: "block" });
        try {
          const page = await context.newPage();
          await loadSlide(page, html, width);
          const dims = await converter.getBodyDimensions(page);
          if (Math.abs(dims.width - width) > 1 || Math.abs(dims.height - 720) > 1)
            throw new Error("Slide dimensions differ from requested aspect ratio");
          const data = await converter.extractSlideData(page);
          if (data.background.type === "image" || data.elements.some(e => e.type === "image" || e.type === "svg"))
            throw new Error("External media is unsupported");
          if (review) await review(await page.screenshot({ type: "jpeg", quality: 85 }), index + 1, signal);
          await converter.rasterizeGradients(page, data, dims, dir);
          const images = data.elements.filter(e => e.type === "image").map(e => e.src);
          if (data.background.type === "image") images.push(data.background.path);
          if (images.some(path => dirname(resolve(path)) !== dir)) throw new Error("Invalid generated media");
          const slide = deck.addSlide();
          await converter.addBackground(data, slide, dir);
          converter.addElements(data, slide, deck);
        } finally { await context.close(); }
      }
      signal.throwIfAborted();
      if (deck.slides.length !== input.html.length) throw new Error("Content produced an unexpected slide count");
      return await deck.write({ outputType: "nodebuffer", compression: true });
    } finally {
      signal.removeEventListener("abort", close);
      try { await browser.close(); } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
    }
  }
  return { ready: async () => { await browserPath(); }, render };
}
module.exports = { windowsRenderer };
