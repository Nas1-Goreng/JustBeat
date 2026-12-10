const { Innertube } = require("youtubei.js");
const util = require("util");
const summarize = (o, depth=0) => {
  if (!o || depth > 2) return typeof o;
  if (Array.isArray(o)) return o.slice(0,2).map(x => summarize(x, depth+1));
  if (typeof o === "object") {
    const r = {};
    for (const k of Object.keys(o).slice(0, 30)) {
      if (["thumbnail","thumbnails","author","artists","album","duration","endpoint"].includes(k)) { r[k] = summarize(o[k], depth+1); continue; }
      r[k] = summarize(o[k], depth+1);
    }
    return r;
  }
  return o;
};
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US" });
  const home = await yt.music.getHomeFeed();
  console.log("HOME SECTIONS", home.sections.length);
  for (const s of home.sections.slice(0,5)) {
    console.log("SECTION", s.header?.title?.toString?.() || s.title?.toString?.(), "| type", s.type, "| items", s.contents?.length, s.items?.length);
    const item = (s.contents||s.items||[])[0];
    if (item) console.log("  ITEM", util.inspect(summarize(item), {depth:4, breakLength:200}).slice(0,1200));
  }
  const ms = await yt.music.search("keshi", { type: "albums" });
  console.log("MUSIC SEARCH keys", Object.keys(ms));
  console.log("albums", ms.albums?.length, util.inspect(summarize(ms.albums?.[0]), {depth:4, breakLength:200}).slice(0,800));
})().catch(e => console.error("FAIL", e));
