const { Innertube } = require("youtubei.js");
const fs = require("fs");
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US" });
  const info = await yt.getInfo("1i8WJ8cRWsE");
  const f = info.chooseFormat({ type: "audio", quality: "best" });
  console.log("format keys", Object.keys(f));
  console.log("url?", JSON.stringify(f.url), "cipher?", JSON.stringify(f.signature_cipher)?.slice(0,80));
  try {
    const stream = await yt.download("1i8WJ8cRWsE", { type: "audio", quality: "best", format: "mp4" });
    console.log("download stream type", stream.constructor.name);
    const chunks = [];
    for await (const c of stream) { chunks.push(c); if (chunks.length > 30) break; }
    console.log("got chunks", chunks.length, "bytes", chunks.reduce((a,b)=>a+b.length,0));
  } catch(e) { console.log("download err", e.message); }
})().catch(e => { console.error("FAIL", e.message); process.exit(1); });
