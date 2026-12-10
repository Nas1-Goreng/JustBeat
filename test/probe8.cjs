const { execFile } = require("child_process");
const ytdlp = "D:/Coding folder/Artchive tune demo desktop/desktop-app/tools/yt-dlp.exe";
const get = (id) => new Promise((res, rej) => execFile(ytdlp, ["-g","-f","bestaudio","--no-warnings",`https://www.youtube.com/watch?v=${id}`], {maxBuffer: 10*1024*1024}, (e,out,err)=> e?rej(new Error(err)):res(out.trim().split(/\r?\n/)[0])));
(async () => {
  const url = await get("1i8WJ8cRWsE");
  console.log("URL len", url.length, url.slice(0,60));
  const r = await fetch(url, { headers: { Range: "bytes=0-2047" } });
  console.log("status", r.status, "type", r.headers.get("content-type"), "len", r.headers.get("content-length"), "range", r.headers.get("content-range"));
  const b = Buffer.from(await r.arrayBuffer());
  console.log("bytes", b.length, "magic", b.slice(4,8).toString());
  const l = await fetch("https://lrclib.net/api/search?track_name=LIMBO&artist_name=keshi");
  console.log("lrclib", l.status);
  const j = await l.json();
  console.log("lrclib results", j.length, j[0] && {id:j[0].id, synced: !!j[0].syncedLyrics, dur:j[0].duration});
})().catch(e => console.error("FAIL", e));
