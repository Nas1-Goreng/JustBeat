const { Innertube } = require("youtubei.js");
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US" });
  const ms = await yt.music.search("keshi");
  console.log("contents len", ms.contents.length);
  for (const sec of ms.contents) {
    console.log("SEC", sec.type, "| title", sec.title?.toString?.(), "| n", sec.contents?.length);
    for (const it of (sec.contents||[]).slice(0,2)) {
      console.log("  ITEM", it.type, "| id", it.id, "| item_type", it.item_type, "| title", it.title?.toString?.(), "| subtitle", it.subtitle?.toString?.(), "| artists", it.artists?.map?.(a=>a.name)?.join(","), "| album", it.album?.name, "| dur", it.duration?.text);
      if (it.endpoint?.payload) console.log("    ep", JSON.stringify(it.endpoint.payload).slice(0,300));
    }
  }
  const vid = ms.contents.flatMap(s=>s.contents||[]).find(i=>i.id && i.id.length===11)?.id;
  console.log("VID", vid);
  if (vid) {
    const up = await yt.music.getUpNext(vid, true);
    console.log("UPNEXT keys", Object.keys(up), "items", up.contents?.length);
    const lyr = await yt.music.getLyrics(vid);
    console.log("LYRICS keys", Object.keys(lyr||{}), "text len", lyr?.description?.toString?.()?.length);
  }
})().catch(e => console.error("FAIL", e));
