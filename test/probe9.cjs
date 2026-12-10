const { Innertube } = require("youtubei.js");
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US" });
  const ex = await yt.music.getExplore();
  console.log("EXPLORE keys", Object.keys(ex), "sections", ex.sections?.length);
  for (const s of (ex.sections||[]).slice(0,6)) console.log("SEC", s.type, s.title?.toString?.(), "n", s.contents?.length);
})().catch(e => console.error("FAIL", e.message));
