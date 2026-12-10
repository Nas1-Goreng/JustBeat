const { Innertube } = require("youtubei.js");
const util = require("util");
(async () => {
  const yt = await Innertube.create({ lang: "en", location: "US" });
  console.log("Music methods", Object.getOwnPropertyNames(Object.getPrototypeOf(yt.music)).filter(n=>n!=="constructor").join(", "));
  const ar = await yt.music.getArtist("UCmgZQKtCNl4imTgMN3f68yg");
  for (const s of ar.sections) {
    console.log("SEC", s.type, "title", s.title?.toString?.(), "keys", Object.keys(s));
    const arr = s.contents || s.items || [];
    console.log("  arr len", arr.length, "first type", arr[0]?.type, "first title", arr[0]?.title?.toString?.(), "first id", arr[0]?.id, "item_type", arr[0]?.item_type);
    if (arr[0]?.contents) console.log("  nested", arr[0].contents.length, arr[0].contents[0]?.type, arr[0].contents[0]?.title?.toString?.());
  }
  try { const sug = await yt.music.getSearchSuggestions("kes"); console.log("SUGGESTIONS", util.inspect(sug, {depth:3}).slice(0,600)); } catch(e) { console.log("sug err", e.message); }
  const home = await yt.music.getHomeFeed();
  const item = home.sections[0].contents[0];
  console.log("HOME ITEM thumb", util.inspect(item.thumbnail, {depth:3}).slice(0,500));
  console.log("HOME ITEM title", item.title?.toString?.(), "id", item.id, "item_type", item.item_type, "sub", item.subtitle?.toString?.());
})().catch(e => console.error("FAIL", e));
