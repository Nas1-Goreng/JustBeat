const { Innertube } = require("youtubei.js");
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US" });
  console.log("created");
  const s = await yt.search("keshi", { type: "video" });
  console.log("search keys", Object.keys(s));
  const vids = s.videos || [];
  console.log("videos", vids.length, vids.slice(0,3).map(v => ({id:v.id, title:v.title?.text || v.title, author:v.author?.name, dur:v.duration?.text})));
  const info = await yt.getInfo("1i8WJ8cRWsE");
  console.log("info", info.basic_info.title, info.basic_info.author, info.basic_info.duration);
  const f = info.chooseFormat({ type: "audio", quality: "best" });
  console.log("format", f && {itag:f.itag, mime:f.mime_type, bitrate:f.bitrate, hasUrl: !!f.url});
  if (f) {
    try { console.log("deciphered", (f.decipher(yt.session.player) || "").slice(0, 80)); } catch(e) { console.log("decipher err", e.message); }
  }
  const home = await yt.music.getHomeFeed();
  console.log("home", home.sections?.length);
})().catch(e => { console.error("FAIL", e); process.exit(1); });
