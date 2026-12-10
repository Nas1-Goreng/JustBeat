const { Innertube } = require("youtubei.js");
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US", retrieve_player: false });
  const album = await yt.music.getAlbum("MPREb_cyHcIte7au5");
  console.log("ALBUM HEADER KEYS", Object.keys(album.header));
  for (const k of Object.keys(album.header)) {
    const v = album.header[k];
    if (v && typeof v === "object") console.log(" ", k, v.type || "", JSON.stringify(v.toString?.()).slice(0,120));
    else console.log(" ", k, JSON.stringify(v)?.slice(0,120));
  }
  const ms = await yt.music.search("keshi");
  const artistItem = ms.contents.flatMap(s=>s.contents||[]).find(i=>i.item_type==="artist");
  console.log("ARTIST ITEM KEYS", Object.keys(artistItem));
  for (const k of ["title","name","subtitle","id","item_type","thumbnail","artists"]) console.log(" ", k, JSON.stringify(artistItem[k]?.toString?.() || artistItem[k])?.slice(0,150));
  const pl = await yt.music.getPlaylist("VLPLA9LMosdHfKs_GCr2qojxYxC0IhTDki_F");
  console.log("PL HEADER KEYS", Object.keys(pl.header));
  console.log("PL strapline", pl.header.strapline_text_one?.toString?.(), "| subtitle", pl.header.subtitle?.toString?.());
})().catch(e => console.error("FAIL", e));
