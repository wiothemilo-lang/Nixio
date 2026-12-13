export const practicePageWidth = 640
export const practicePageHeight = 800

const ink = "#19212c"

function paper(upper, lower) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${practicePageWidth}" height="${practicePageHeight}" viewBox="0 0 640 800">
  <defs>
    <pattern id="tone" width="6" height="6" patternUnits="userSpaceOnUse">
      <circle cx="1" cy="1" r=".85" fill="#495465" opacity=".55"/>
    </pattern>
    <clipPath id="upper"><rect x="28" y="28" width="584" height="361"/></clipPath>
    <clipPath id="lower"><rect x="28" y="411" width="584" height="361"/></clipPath>
  </defs>
  <rect width="640" height="800" fill="#fcfbf5"/>
  <g stroke="${ink}" stroke-linecap="round" stroke-linejoin="round">
    <g clip-path="url(#upper)">${upper}</g>
    <g clip-path="url(#lower)">${lower}</g>
    <g stroke-width="3" fill="none">
      <rect x="28" y="28" width="584" height="361"/>
      <rect x="28" y="411" width="584" height="361"/>
    </g>
  </g>
</svg>`
}

function bubble(x, y, rx, ry, tailX, tailY) {
  const cut = x + rx * .48
  const rim = y + ry * .88
  return `<path fill="#fff" stroke-width="2.7" d="M${cut} ${rim} A${rx} ${ry} 0 1 0 ${x - rx * .48} ${rim} L${tailX} ${tailY}Z"/>`
}

function gull(x, y, scale) {
  return `<path transform="translate(${x} ${y}) scale(${scale})" d="M-19 1q13-5 19 5q9-11 20-7" fill="none" stroke-width="2"/>`
}

function lighthouse(x, y, scale) {
  return `<g transform="translate(${x} ${y}) scale(${scale})" stroke-width="3">
    <path fill="#ecedf0" d="M-24 112l9-86h30l11 86z"/>
    <path fill="#637386" d="M-21 85l3-22h37l3 22zM-16 48l2-22h29l3 22z"/>
    <path fill="#fff5c8" d="M-17 5h34v21h-34z"/>
    <path fill="${ink}" d="M-22 5L0-10 22 5zM-4 112V97h8v15z"/>
    <path fill="none" d="M0 7v17m-25 3h50m-5 6h-41"/>
  </g>`
}

function courier(x, y, scale) {
  return `<g transform="translate(${x} ${y}) scale(${scale})" stroke-width="3">
    <path fill="#96a5b4" d="M-76 112q4-51 28-59l22-9h46l38 20q11 22 15 48v34H-80z"/>
    <path fill="url(#tone)" stroke="none" d="M-30 56L-9 91l35-41 32 14 15 48v34H23L8 95l-28 51h-60l4-35 17-43z"/>
    <path fill="#f6e7d0" d="M-32-16q-4-45 37-45q41 4 41 36l-2 14 9 12-10 4q-3 24-19 33l-5 20-32 9-17-29q-18-17-2-54z"/>
    <path fill="${ink}" d="M-47-17q2-52 50-51 39 3 47 33l-15 6-9-10-5 19-13-13-7 26-12-13-9 31q-21-8-27-28z"/>
    <path fill="none" d="M27-12q8-1 11 3m-12 27 10 1m-51-24q-6-9-11-2-4 8 4 17"/>
    <circle cx="34" cy="-3" r="2" fill="${ink}"/>
    <path fill="#c4b4a0" d="M-37 46q22 11 58-4l10 20q-16 10-28 9l-9 30-25-10 14-25-23-4z"/>
    <path fill="none" d="M-62 143l7-28m69-20 25 51"/>
  </g>`
}

function lantern(x, y, scale) {
  return `<g transform="translate(${x} ${y}) scale(${scale})" stroke-width="3">
    <path fill="none" d="M-10-28q-5-22 10-22t10 22"/>
    <path fill="#fdf3ca" d="M-21-22h42l-4 47h-34z"/>
    <path fill="${ink}" d="M-21-22l10-9h22l10 9zM-20 25h40v5h-40z"/>
    <path fill="#d29d56" d="M0-10q13 15 0 27q-9-6 0-27z"/>
    <path fill="none" d="M-12-19l2 42m24-42-3 42"/>
  </g>`
}

const shore = paper(
  `<rect x="28" y="28" width="584" height="361" fill="#ced6dc" stroke="none"/>
  <path fill="#a3b5bd" stroke="none" d="M28 232l106-4 27-29 44 25 51-15 64 21 54-8 79-14 55 10 104-42v213H28z"/>
  <path fill="#7e929f" stroke-width="2" d="M28 308q141-31 307-17 186 19 277-20v118H28z"/>
  <path fill="url(#tone)" stroke="none" d="M28 320q183-43 335-15t249-32v116H28z"/>
  <path fill="none" opacity=".63" d="M55 248l77-4m58 9 39 1m219-15 62 3m-33 19 93-7M45 339l69-11m368-12 64-8m-55 38 86-16"/>
  <path fill="#bac3cb" d="M430 354l45-40 43-13 29 23 22-8 43 28v45H426z"/>
  ${lighthouse(518, 285, .38)}
  ${gull(302, 115, 1.15)}
  ${gull(344, 143, .7)}
  ${courier(265, 282, 1.03)}
  ${bubble(150, 106, 98, 56, 211, 216)}
  ${bubble(478, 159, 114, 55, 442, 250)}`,
  `<rect x="28" y="411" width="584" height="361" fill="#aabac3" stroke="none"/>
  <circle cx="148" cy="498" r="42" fill="#fcf2d1" stroke="none"/>
  <path fill="#c5cdd4" d="M28 641l93-61 54 30 79-51 65 31 30-19 83 34 85-47 95 29v185H28z"/>
  <path fill="url(#tone)" d="M28 679l120-34 57 21 105-34 64 13 70-26 109 23 59-19v149H28z"/>
  <path fill="#5e6d7b" d="M28 725l77-34 35 2 71 33 71-16 90 21 46-12 97 10 97-26v69H28z"/>
  <path fill="none" stroke-width="2" d="M28 748l81-26 27-2 83 29m166-1 32-9 89 7m-443-62 37-11m454 19 38-12"/>
  ${courier(216, 679, 1.43)}
  ${lantern(340, 694, 1.27)}
  ${bubble(432, 518, 154, 86, 316, 619)}`,
)

const beacon = paper(
  `<rect x="28" y="28" width="584" height="361" fill="#78899f" stroke="none"/>
  <circle cx="128" cy="119" r="61" fill="#f8f1d4" stroke="none"/>
  <path fill="none" opacity=".7" d="M48 109l24-2m-10 38 70-4m-84 24 43-1m17-18 42-3"/>
  <path fill="#aab5c3" stroke="none" d="M244 131l368-75v147l-370-60z"/>
  <path fill="url(#tone)" stroke="none" d="M244 131l368-75v147l-370-60z"/>
  <path fill="#515e70" d="M28 339l110-38 75-5 25-23 103 30 63-15 111 17 97-34v118H28z"/>
  ${lighthouse(228, 122, 1.62)}
  <path fill="none" d="M61 353l72-23m174 10 42 9m131 12 84-11M47 372l134-23 38 3"/>
  ${gull(368, 188, .9)}
  <!-- ピカッ: hand-lettered so the artwork needs no installed Japanese font. -->
  <g transform="translate(329 210) rotate(-10)" fill="none" stroke-width="2.4">
    <path d="M1 2v17q0 6 7 6h15M2 13l17-6m12 3h21l-3 14q-1 3-6 2M43 1q-1 15-13 25m28-16 4 6m4-9 4 6m8-2q-3 12-16 16"/>
    <circle cx="23" cy="2" r="3"/>
  </g>
  ${bubble(508, 155, 59, 107, 437, 293)}`,
  `<rect x="28" y="411" width="584" height="361" fill="#dae1e5" stroke="none"/>
  <path fill="#a7b5c0" d="M28 715l122-50 64 19 77-57 116 13 89-62 116 25v169H28z"/>
  <path fill="url(#tone)" stroke="none" d="M28 722l122-50 64 19 77-57 116 13 89-62 116 25v162H28z"/>
  <path fill="#607181" d="M28 740l102-19 78 18 82-23 104 29 108-18 110 11v34H28z"/>
  ${courier(214, 663, 1.03)}
  ${lantern(307, 701, .91)}
  ${bubble(150, 499, 86, 52, 177, 579)}
  <path fill="none" stroke-width="3" d="M113 490l4 18 6-11 6 11 4-18m7 18 8-19 8 19m-13-6h10m11-13h8m-4 0v19m-4 0h8m6-19h12m-6 0v19m12-19v12m0 6v1"/>
  ${bubble(464, 568, 128, 61, 371, 645)}`,
)

export const practiceArtwork = Object.freeze([shore, beacon])
