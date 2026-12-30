// The starter sample's pictures, drawn here so that a first run needs no download, key or model. Plain shapes and gradients:
// they are stored and served like any imported SVG, which the page only ever shows as an image.

export type SampleArtwork = { svg: string; width: number; height: number }

const svg = (width: number, height: number, body: string): SampleArtwork =>
  ({ svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`, width, height })

const windows = (x: number, y: number, columns: number, rows: number, color: string) => Array.from({ length: columns * rows }, (_, i) =>
  (i * 7 + columns) % 5 < 2 ? '' : `<rect x="${x + (i % columns) * 44}" y="${y + Math.floor(i / columns) * 58}" width="22" height="30" rx="2" fill="${color}" opacity="${(0.12 + ((i * 13) % 7) / 24).toFixed(2)}"/>`).join('')
const rain = (count: number, width: number, height: number) => Array.from({ length: count }, (_, i) => {
  const x = (i * 197) % width, y = (i * 131) % height
  return `<path d="M${x} ${y}l-7 ${30 + (i % 4) * 9}" opacity="${(0.1 + (i % 5) / 28).toFixed(2)}"/>`
}).join('')

const alley = svg(1280, 720, `<defs>
<linearGradient id="sky" x2="0" y2="1"><stop stop-color="#0b1026"/><stop offset=".62" stop-color="#2a2a5c"/><stop offset="1" stop-color="#59406f"/></linearGradient>
<linearGradient id="left" x2="1"><stop stop-color="#080a14"/><stop offset="1" stop-color="#151a33"/></linearGradient>
<linearGradient id="right" x1="1" x2="0"><stop stop-color="#0a0912"/><stop offset="1" stop-color="#211a33"/></linearGradient>
<linearGradient id="ground" x2="0" y2="1"><stop stop-color="#231f42"/><stop offset="1" stop-color="#090a13"/></linearGradient>
<radialGradient id="blue"><stop stop-color="#6f8cff" stop-opacity=".75"/><stop offset="1" stop-color="#6f8cff" stop-opacity="0"/></radialGradient>
<radialGradient id="amber"><stop stop-color="#ffae4a" stop-opacity=".7"/><stop offset="1" stop-color="#ffae4a" stop-opacity="0"/></radialGradient>
</defs>
<rect width="1280" height="720" fill="url(#sky)"/><circle cx="650" cy="300" r="330" fill="url(#amber)" opacity=".5"/>
<path d="M520 200h70v-60h50v80h60V160h64v300H520Z" fill="#191a38"/>
<path d="M0 0h330l130 120v380L330 560 0 640Z" fill="url(#left)"/><path d="M1280 0H920L800 110v390l120 70 360 80Z" fill="url(#right)"/>
${windows(40, 60, 6, 6, '#8fa5ff')}${windows(960, 70, 6, 6, '#ffc67d')}
<path d="M0 640 460 500h340l480 150v70H0Z" fill="url(#ground)"/>
<circle cx="392" cy="250" r="190" fill="url(#blue)"/><rect x="352" y="150" width="78" height="196" rx="10" fill="#131a3a" stroke="#8aa0ff" stroke-width="6"/><path d="M374 186h34M374 222h34M391 186v84M374 300h34" stroke="#c3ceff" stroke-width="7" stroke-linecap="round" fill="none"/>
<circle cx="884" cy="212" r="180" fill="url(#amber)"/><rect x="812" y="166" width="146" height="76" rx="12" fill="#2a1a14" stroke="#ffb65c" stroke-width="6"/><path d="M838 204h28l12-18 14 36 12-18h28" stroke="#ffdca8" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
<path d="M340 720 384 530h26l6 190Z" fill="#7f96ff" opacity=".3"/><path d="M850 720 868 530h34l44 190Z" fill="#ffae4a" opacity=".26"/><ellipse cx="640" cy="640" rx="260" ry="26" fill="#8b78c9" opacity=".22"/>
<path d="M618 560c-4-62 2-104 24-112 22 8 28 50 24 112Z" fill="#10142b"/><circle cx="642" cy="436" r="15" fill="#10142b"/><path d="M590 424c10-46 94-46 104 0Z" fill="#3b4a96"/><path d="M642 390v62" stroke="#0c1022" stroke-width="4"/>
<path d="M618 572c-2 44 4 78 24 84 20-6 26-40 24-84Z" fill="#10142b" opacity=".45"/>
<g stroke="#c9d4ff" stroke-width="2" stroke-linecap="round">${rain(90, 1280, 720)}</g>`)

const kira = svg(800, 1000, `<defs>
<linearGradient id="back" x2="0" y2="1"><stop stop-color="#191d3a"/><stop offset="1" stop-color="#0c0e1b"/></linearGradient>
<linearGradient id="coat" x2=".3" y2="1"><stop stop-color="#5468c9" stop-opacity=".95"/><stop offset="1" stop-color="#1d2656"/></linearGradient>
<radialGradient id="glow"><stop stop-color="#7f93ff" stop-opacity=".55"/><stop offset="1" stop-color="#7f93ff" stop-opacity="0"/></radialGradient>
<radialGradient id="warm"><stop stop-color="#ffb35a" stop-opacity=".45"/><stop offset="1" stop-color="#ffb35a" stop-opacity="0"/></radialGradient>
</defs>
<rect width="800" height="1000" fill="url(#back)"/><circle cx="250" cy="360" r="360" fill="url(#glow)"/><circle cx="650" cy="620" r="320" fill="url(#warm)"/>
<path d="M130 1000c8-220 74-330 196-368h148c122 38 188 148 196 368Z" fill="url(#coat)"/>
<path d="M326 632c20 70 48 108 74 120 26-12 54-50 74-120l-30-14h-88Z" fill="#e5a14f"/><path d="M352 560h96v72c-14 28-30 42-48 42s-34-14-48-42Z" fill="#d6a184"/>
<path d="M282 380c0-92 46-150 118-150s118 58 118 150c0 104-50 196-118 196S282 484 282 380Z" fill="#edbd9f"/>
<path d="M262 452c-30-160 24-268 138-268s172 104 138 272c-10-70-30-118-66-150-52 34-116 46-172 40-22 28-34 62-38 106Z" fill="#171a30"/>
<path d="M262 452c-6 60 2 104 26 140 8-52 6-96-2-150ZM538 456c6 58-4 102-28 136-6-50-4-92 4-144Z" fill="#171a30"/>
<path d="M330 402c14-10 34-10 46 0M424 402c14-10 34-10 46 0" stroke="#171a30" stroke-width="9" stroke-linecap="round" fill="none"/><circle cx="354" cy="420" r="9" fill="#20264a"/><circle cx="448" cy="420" r="9" fill="#20264a"/>
<path d="M398 432l-8 46h18" stroke="#c48a6d" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M372 516c18 12 40 12 58 0" stroke="#a9574f" stroke-width="9" stroke-linecap="round" fill="none"/>
<path d="M326 632 300 700l72 300M474 632l26 68-72 300" stroke="#a9b7ff" stroke-width="5" stroke-opacity=".7" fill="none"/><path d="M180 860c20-90 60-150 116-180M620 860c-20-90-60-150-116-180" stroke="#cdd6ff" stroke-width="4" stroke-opacity=".4" fill="none"/>
<g fill="#cfd8ff"><circle cx="246" cy="800" r="6" opacity=".6"/><circle cx="290" cy="910" r="5" opacity=".5"/><circle cx="560" cy="770" r="6" opacity=".6"/><circle cx="520" cy="900" r="5" opacity=".5"/><circle cx="600" cy="930" r="4" opacity=".5"/></g>`)

const umbrella = svg(1000, 800, `<defs>
<linearGradient id="back" x2="0" y2="1"><stop stop-color="#10172a"/><stop offset="1" stop-color="#0a0c15"/></linearGradient>
<linearGradient id="canopy" x2="1" y2="1"><stop stop-color="#5cf0c8"/><stop offset=".5" stop-color="#5b8bff"/><stop offset="1" stop-color="#b06cff"/></linearGradient>
<radialGradient id="glow"><stop stop-color="#59dcd0" stop-opacity=".5"/><stop offset="1" stop-color="#59dcd0" stop-opacity="0"/></radialGradient>
</defs>
<rect width="1000" height="800" fill="url(#back)"/><circle cx="500" cy="330" r="400" fill="url(#glow)"/><ellipse cx="500" cy="712" rx="230" ry="20" fill="#5b8bff" opacity=".22"/>
<path d="M180 400C200 220 330 120 500 120s300 100 320 280c-34-36-76-36-107 0-32-36-75-36-106 0-32-36-75-36-107 0-32-36-75-36-107 0-31-36-74-36-106 0-31-36-73-36-107 0Z" fill="url(#canopy)" fill-opacity=".34" stroke="url(#canopy)" stroke-width="10" stroke-linejoin="round"/>
<path d="M500 120C430 190 396 290 393 400M500 120c70 70 104 170 107 280M500 120C370 170 300 270 287 400M500 120c130 50 200 150 213 280" stroke="#d7fff4" stroke-opacity=".5" stroke-width="5" fill="none"/>
<path d="M500 84v560c0 70 92 70 92 6" stroke="#e8ecff" stroke-width="13" stroke-linecap="round" fill="none"/><path d="M592 650c0 64-92 64-92-6" stroke="#ffb35a" stroke-width="17" stroke-linecap="round" fill="none"/>
<g stroke="#c9d4ff" stroke-width="3" stroke-linecap="round" opacity=".7">${rain(34, 1000, 800)}</g>`)

export const sampleArtwork = { alley, kira, umbrella }
