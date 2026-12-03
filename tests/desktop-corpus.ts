// Supplemental: a seeded corpus of small mail bodies in the shapes that hide, clip, transform and
// colour content (pseudo-elements, clipping, masks, filters, transforms, gradients, text fill,
// malformed styles, custom properties, media and supports, attribute and structure selectors), for
// the desktop checks' paint oracle. No real mail.

export type CorpusImage = { url: string; width: number; height: number; color: [number, number, number] }
export type CorpusDocument = { name: string; html: string; images: CorpusImage[]; dark: boolean; width: number }

const COLORS: [number, number, number][] = [
  [255, 0, 0],
  [0, 200, 0],
  [0, 0, 255],
  [255, 0, 255],
  [0, 200, 200],
  [255, 140, 0]
]

function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

export function corpus(count: number, seed = 20261026): CorpusDocument[] {
  const next = random(seed)
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)]!
  const documents: CorpusDocument[] = []
  for (let index = 0; index < count; index++) {
    const images: CorpusImage[] = []
    // Pseudo-element images, named in rules by a class of their own.
    const pseudo: { kind: string; url: string; name: string }[] = []
    // Class names of this document's own, for pieces that bring their own rules.
    let named = 0
    const own = () => `k${index}x${named++}`
    const generated = (kind: string, width: number, height: number) => {
      const name = `u${pseudo.length}`
      pseudo.push({ kind, url: image(width, height), name })
      return name
    }
    const image = (width: number, height: number) => {
      const url = `https://cdn.test/${index}/${images.length}.png`
      images.push({ url, width, height, color: COLORS[images.length % COLORS.length]! })
      return url
    }
    // Wrappers that hide, clip, transform or leave alone what they hold.
    const wrap = (inner: string) =>
      pick([
        (x: string) => x,
        (x: string) => `<div style="display:none">${x}</div>`,
        (x: string) => `<div style="visibility:hidden">${x}</div>`,
        (x: string) => `<div style="opacity:${pick(['0.05', '0.5', '1'])}">${x}</div>`,
        (x: string) => `<div style="height:${pick(['0', '1px', '2px', '60px'])};overflow:hidden">${x}</div>`,
        (x: string) => `<div style="max-height:0;overflow:hidden">${x}</div>`,
        (x: string) => `<div style="clip-path:${pick(['inset(100%)', 'inset(10%)', 'circle(0)'])}">${x}</div>`,
        (x: string) => `<div style="mask-image:linear-gradient(transparent,transparent);-webkit-mask-image:linear-gradient(transparent,transparent)">${x}</div>`,
        (x: string) => `<div style="filter:${pick(['opacity(0)', 'blur(2px)', 'brightness(0)'])}">${x}</div>`,
        (x: string) => `<div style="transform:${pick(['scale(0)', 'translateX(-5000px)', 'rotate(10deg)', 'scale(0.01)'])}">${x}</div>`,
        (x: string) => `<p style="text-indent:-9999px">${x}</p>`,
        (x: string) => `<div style="content-visibility:hidden">${x}</div>`,
        (x: string) => `<div style="contain:paint;height:${pick(['1px', '50px'])}">${x}</div>`,
        (x: string) => `<div style="font-size:0">${x}</div>`,
        (x: string) => `<div class="hide-mobile">${x}</div>`,
        (x: string) => `<div class="hide-desktop">${x}</div>`,
        (x: string) => `<div class="supported">${x}</div>`,
        (x: string) => `<div class="unsupported">${x}</div>`,
        (x: string) => `<div class="variable">${x}</div>`,
        (x: string) => `<div style="${pick(['display:/**/none', 'display:none;display:bogus', 'display:none;display:block', 'visibility:hidden;visibility:wrong'])}">${x}</div>`,
        // Transforms decided by their matrices: identity, translation and axis scaling, or turns,
        // skews, flips and perspective.
        (x: string) =>
          `<div style="${pick(['transform:translateZ(0)', 'transform:rotate(0deg)', 'transform:scale(1)', 'transform:translate(0)', 'transform:matrix(1,0,0,1,0,0)', 'transform:translate(6px,3px)', 'transform:scale(1.5);transform-origin:0 0', 'translate:4px 2px', 'scale:1.2;transform-origin:0 0', 'transform:skewX(10deg)', 'scale:-1 1', 'transform:perspective(100px) translateZ(10px)', 'rotate:x 20deg', 'rotate:5deg'])}">${x}</div>`,
        // Zoom, writing direction and mode, blending.
        (x: string) => `<div style="zoom:${pick(['2', '0.5', '0.05'])}">${x}</div>`,
        (x: string) => `<div dir="rtl">${x}</div>`,
        (x: string) => `<div style="writing-mode:${pick(['vertical-rl', 'vertical-lr'])};height:200px">${x}</div>`,
        (x: string) => `<div style="mix-blend-mode:${pick(['multiply', 'screen', 'normal'])}">${x}</div>`
      ])(inner)
    // Pieces that name images in every way mail does.
    const piece = () =>
      pick([
        () => `<img src="${image(40, 40)}" width="40" height="40" alt="">`,
        () => `<img src="${image(24, 24)}" alt="">`,
        () => `<img src="${image(1, 1)}" width="1" height="1" alt="">`,
        () => `<img src="${image(300, 1)}" width="300" height="1" alt="">`,
        () => `<img src="${image(40, 40)}" width="40" height="40" style="${pick(['width:0', 'height:2px', 'max-width:1px', 'display:none', 'object-position:-9999px 0'])}" alt="">`,
        () => `<div style="height:40px;background:url(${image(8, 8)})">bg</div>`,
        () => `<div style="height:40px;background-image:linear-gradient(#fff,#eee),url(${image(8, 8)})">layered</div>`,
        () => `<div class="${generated('pb', 8, 8)}">pseudo bg</div>`,
        () => `<span class="${generated('pc-sized', 30, 30)}">sized</span>`,
        () => `<span class="${generated('pc-unsized', 30, 30)}">unsized</span>`,
        () => `<span class="${generated('pc-none', 8, 8)}">none</span>`,
        () => `<span class="${generated('pc-moved', 30, 30)}">moved</span>`,
        () => `<ul><li style="list-style-image:url(${image(8, 8)})">item</li></ul>`,
        () => `<div style="height:40px;background-image:url(${image(8, 8)})!important">important</div>`,
        () => `<div style="height:40px;background:#ffffff url(${image(8, 8)}) no-repeat !important;color:#111111!important">important shorthand</div>`,
        () => `<div class="lone"><img src="${image(40, 40)}" width="40" height="40" alt=""></div>`,
        () => `<p class="first-hidden"><img src="${image(40, 40)}" width="40" height="40" alt=""><img src="${image(40, 40)}" width="40" height="40" alt=""></p>`,
        // Pseudo-elements, list markers and border images clipped or drawn nowhere (never fetched).
        () => `<div style="width:20px;height:20px;overflow:hidden"><span class="${generated('pc-sized', 40, 40)}"></span></div>`,
        () => `<ul style="overflow:hidden;padding-left:0"><li style="list-style-image:url(${image(8, 8)})">outside marker</li></ul>`,
        () => `<div style="border:10px solid #cccccc;border-image:url(${image(8, 8)}) 30;border-image-width:${pick(['0', '10px'])}">border image</div>`,
        // Background sizes against every positioning and painting area.
        () =>
          `<div style="width:100px;height:100px;box-sizing:border-box;font-size:10px;background-image:url(${image(8, 8)});background-size:${pick(['1% 1%', '2px 2px', '50% 50%', 'cover', 'contain', 'auto', 'auto 20px', '3em 3em', '20px'])};` +
          `background-repeat:${pick(['no-repeat', 'repeat', 'repeat-x', 'repeat-y', 'space', 'round'])};background-position:${pick(['0 0', '100% 100%', 'center', '200px 0', 'calc(100% - 10px) 5px', '-30px -30px'])};` +
          `background-origin:${pick(['padding-box', 'border-box', 'content-box'])};background-clip:${pick(['border-box', 'padding-box', 'content-box'])};padding:${pick(['0', '10px', '49px'])};border:${pick(['0', '5px solid #cccccc'])}">sized</div>`,
        () => `<div style="width:100px;height:${pick(['10px', '60px'])};overflow:hidden"><div style="width:100px;height:100px;background:url(${image(8, 8)}) 0 ${pick(['0', '50px'])} / 20px 20px no-repeat">clipped layer</div></div>`,
        // Backgrounds sized by their own image, not repeated: a hero, a pixel on a big box, and
        // pictures placed off or partly off their box.
        () => `<table width="600"><tr><td background="${image(300, 100)}" style="background-repeat:no-repeat" height="120">hero cell</td></tr></table>`,
        () => `<div style="height:${pick(['120px', '300px'])};background:url(${image(pick([300, 1, 8]), pick([100, 1, 8]))}) ${pick(['0 0', 'center', '100% 100%', '400px 0', '-6px -6px', '637px 0'])} no-repeat">own size</div>`,
        () => `<div style="width:300px;height:300px;background:url(${image(1, 1)}) no-repeat">pixel</div>`,
        // A size given 2px or less one way, whatever the other.
        () => `<div style="width:100px;height:100px;background:url(${image(8, 8)});background-size:${pick(['auto 1px', '1px auto', '1% auto', 'auto 2px', 'auto 3px'])}">thin size</div>`,
        // Every image function and url() form: image-set candidates by density and type, the
        // unsupported functions around a picture, a mail's own data: picture beside one, quoting
        // and escapes.
        () => `<div style="height:60px;background-image:${pick(['image-set', '-webkit-image-set'])}(url(${image(8, 8)}) 1x, url('${image(16, 16)}') 2x${pick(['', ' type("image/png")', ' type("image/avif")'])})">image set</div>`,
        () => `<div style="height:60px;background-image:image-set(url(${image(8, 8)}) 1x type("image/avif"), url(${image(8, 8)}) 1x type("image/webp"))">typed set</div>`,
        () => `<div style="height:60px;background-image:-webkit-cross-fade(url(${image(8, 8)}), url(${image(8, 8)}), 50%)">cross-fade</div>`,
        () => `<div style="height:60px;background-image:url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7), url(${image(8, 8)})">data beside</div>`,
        () => {
          const url = image(8, 8)
          return `<div style="height:60px;background-image:${pick([`url(${url})`, `url('${url}')`, `URL(${url})`, `url(  ${url}  )`, `url('${url.replace('.png', '\\2e png')}')`, `u\\72l(${url})`])}">url form</div>`
        },
        () => `<div style="height:60px;background:url(${image(8, 8)});background-blend-mode:${pick(['normal', 'multiply', 'screen'])};background-color:#ffffff">blend</div>`,
        // Pictures covered by what is painted above them, wholly or in part: a table under its
        // cell, a box inside or moved up over it, an <img> under a box, an inset or later outer
        // shadow, a wide border, a box clicks pass through, and faded ones.
        () => `<table background="${image(8, 8)}" cellspacing="0" cellpadding="0" width="300"><tr><td bgcolor="#ffffff" height="60">covered cell</td></tr></table>`,
        () => `<div style="width:120px;height:80px;background:url(${image(8, 8)})"><div style="height:${pick(['80px', '40px'])};background:${pick(['#ffffff', 'linear-gradient(#ffffff,#eeeeee)', 'rgba(255,255,255,0.5)'])};pointer-events:${pick(['auto', 'none'])};opacity:${pick(['1', '1', '0.5'])}">over</div></div>`,
        () => `<div style="height:80px;background:url(${image(8, 8)})"></div><div style="position:relative;top:-${pick(['80', '40'])}px;height:80px;background:#ffffff">moved over</div>`,
        () => `<div><img src="${image(40, 40)}" width="120" height="80" style="display:block" alt=""><div style="position:relative;top:-80px;height:${pick(['80px', '30px'])};background:#ffffff"></div></div>`,
        () => `<div style="height:60px;background:url(${image(8, 8)});box-shadow:inset 0 0 0 ${pick(['100px', '5px'])} #ffffff">inset</div>`,
        () => `<div style="height:60px;background:url(${image(8, 8)})"></div><div style="height:1px;box-shadow:0 0 0 ${pick(['80px', '2px'])} #ffffff"></div>`,
        () => `<div style="height:80px;background:url(${image(8, 8)})"><div style="width:0;height:0;border:${pick(['40px', '10px'])} solid #ffffff"></div></div>`,
        // Covers that probe for what measuring might change (a style attribute, a class, :has(), the
        // root's attributes while a wide body is fitted) or let clicks through.
        () => {
          const cover = own()
          const [sheet, attributes] = pick([
            [`.${cover}{pointer-events:none} .${cover}[style]{display:none}`, ''],
            [`.${cover}{pointer-events:none} [class*="${cover}"][style]{display:none}`, ''],
            [`.${cover}{pointer-events:none} div:has(> .${cover}[style]) .${cover}{display:none}`, ''],
            [`.${cover}{pointer\\-events:none!important} .${cover}[style]{display:none}`, ''],
            ['', ' style="pointer-events:none!important"'],
            ['', ' inert'],
            [`html[style] .${cover}, html[class] .${cover}{display:none}`, '']
          ])
          return `<style>.${cover}{height:60px;background:#ffffff} ${sheet}</style><div style="height:60px;background:url(${image(8, 8)})"><div class="${cover}"${attributes}></div></div>${pick(['', '<div style="width:900px;height:1px"></div>'])}`
        },
        // Decorations on a hero (a thin inset ring, a small label, a pseudo-element that isn't
        // painted) and covers that hide it all (an inset band, a pseudo as large as it, a scaled one).
        () => {
          const hero = own()
          return `<style>${pick([
            '',
            `.${hero}::before{content:"New";display:inline-block;background:#ffffff;padding:2px 6px}`,
            `.${hero}::before{content:"";display:block;width:300px;height:120px;background:#ffffff;${pick(['opacity:0', 'visibility:hidden', 'display:none'])}}`,
            `.${hero}::before{content:"";display:block;width:300px;height:120px;background:#ffffff}`,
            `.${hero}::before{content:"";display:block;width:10px;height:10px;background:#ffffff;transform:scale(40)}`
          ])}</style><div class="${hero}" style="width:300px;height:120px;background:url(${image(8, 8)});box-shadow:${pick(['none', 'inset 0 0 0 1px #ffffff', 'inset 0 0 0 70px #ffffff', 'inset 4px 4px 0 2px #ffffff'])}">hero</div>`
        },
        // Backgrounds a sender writes through cascade layers, @scope, @container, @starting-style
        // or an animation, and thin decorations laid over one.
        () => {
          const box = own()
          const url = image(8, 8)
          return pick([
            `<style>@layer s${box}{.${box}{background-image:url(${url})!important;height:60px}}</style><div class="${box}">layered bg</div>`,
            `<style>@scope (.${box}){:scope{background-image:url(${url})!important;height:60px}}</style><div class="${box}">scoped bg</div>`,
            `<div style="container-type:inline-size"><style>@container (min-width:${pick(['300px', '3000px'])}){.${box}{background:url(${url});height:60px}}</style><div class="${box}">container bg</div></div>`,
            `<style>.${box}{height:60px} @starting-style{.${box}{background:url(${url})}}</style><div class="${box}">starting bg</div>`,
            `<style>.${box}{height:60px;background:url(${url});animation:k${box} .05s forwards} @keyframes k${box}{to{visibility:hidden}}</style><div class="${box}">animated bg</div>`,
            `<style>.${box}{height:60px;background:#ffffff;visibility:hidden;animation:k${box} .05s .02s forwards} @keyframes k${box}{to{visibility:visible}}</style><div style="height:60px;background:url(${url})"><div class="${box}"></div></div>`,
            `<div style="width:300px;height:80px;background:url(${url})"><div style="width:300px;height:80px;${pick(['outline:1px solid #ffffff', 'box-shadow:0 2px 0 #222222', 'outline:3px solid #ffffff;outline-offset:-6px', 'box-shadow:inset 0 0 0 2px #ffffff'])}"></div></div>`
          ])
        },
        // An <img> with only a srcset, shown at its candidate's density.
        () => `<img srcset="${image(16, 16)} 1x, ${image(pick([32, 4]), pick([32, 4]))} 2x" alt="">`,
        // An <img> placed by object-fit and object-position.
        () => `<img src="${image(pick([8, 300]), pick([8, 100]))}" width="100" height="100" style="object-fit:${pick(['fill', 'contain', 'cover', 'none', 'scale-down'])};object-position:${pick(['50% 50%', '0 0', '200% 0', '-150px 0', 'calc(100% - 4px) 0'])}" alt="">`
      ])()
    // Colour pieces: designs mail draws, all readable as drawn.
    const colour = () =>
      pick([
        () => `<div style="background-image:linear-gradient(#ffffff,#ffffff),url(${image(8, 8)});color:#111111;padding:6px">Gradient over a picture</div>`,
        () => `<div style="background-image:url(${image(8, 8)}),linear-gradient(#ffffff,#f4f4f4);color:#111111;padding:6px">Picture over a gradient</div>`,
        () => `<div style="background-image:linear-gradient(rgba(255,255,255,0.6),rgba(255,255,255,0.6)),url(${image(8, 8)});color:#111111;padding:6px">Veil over a picture</div>`,
        () => `<div style="width:600px;height:${pick(['60px', '200px'])};background:url(${image(8, 8)}) no-repeat,linear-gradient(#ffffff,#ffffff);color:#111111">Small picture on a white panel</div>`,
        // Veils of every alpha over pictures, and translucent boxes on them, with dark and light words.
        () => {
          const [veil, words] = pick([['255,255,255', '#111111'], ['0,0,0', '#ffffff'], ['255,255,255', '#ffffff']])
          return `<div style="width:600px;height:${pick(['60px', '120px'])};background-image:linear-gradient(rgba(${veil},${pick(['0.05', '0.15', '0.3', '0.6', '0.9'])}),rgba(${veil},${pick(['0.05', '0.3', '0.9'])})),url(${image(8, 8)});color:${words}">Veiled words</div>`
        },
        () => `<div style="width:600px;background:url(${image(8, 8)})"><div style="background:rgba(${pick(['255,255,255', '0,0,0'])},${pick(['0.1', '0.3', '0.7'])});color:${pick(['#111111', '#ffffff'])};padding:6px">Words on a translucent box</div></div>`,
        // Words drawn through a gradient (background-clip: text), and words laid over an <img>.
        () => `<div style="background:#ffffff;padding:6px"><span style="background:linear-gradient(${pick(['#000000,#333333', '#ffffff,#eeeeee', '#1a73e8,#0b3d91'])});-webkit-background-clip:text;background-clip:text;color:transparent;font-size:24px">Gradient title</span></div>`,
        () => `<img src="${image(300, 100)}" width="300" height="100" style="display:block" alt=""><div style="margin-top:-100px;height:100px;color:${pick(['#111111', '#ffffff'])}">Words on a photo</div>`,
        // Colours a sender writes through layers, @scope, revert-layer, all and @property.
        () => {
          const box = own()
          return pick([
            `<style>@layer s${box}{.${box}{background:#ffffff!important;color:#111111!important}}</style><div class="${box}" style="padding:6px">Layered panel</div>`,
            `<style>@scope (.${box}){:scope{background:#ffffff!important;color:#222222!important}}</style><div class="${box}" style="padding:6px">Scoped panel</div>`,
            `<style>.${box}{background:#ffffff;color:#111111} .${box}{color:revert-layer!important;background-color:revert-layer!important}</style><div class="${box}" style="padding:6px">Reverted panel</div>`,
            `<style>.${box}{all:revert;background:#ffffff;color:#111111;padding:6px}</style><div class="${box}">All reverted</div>`,
            `<style>@property --p${box}{syntax:'<color>';inherits:false;initial-value:#ffffff} .${box}{background:var(--p${box});color:#111111;padding:6px}</style><div class="${box}">Registered panel</div>`
          ])
        },
        () => `<div style="background-image:url(${image(300, 100)}),linear-gradient(#ffffff,#ffffff);background-repeat:no-repeat;color:#111111;padding:6px">Hero on a white gradient</div>`,
        () => `<div style="background:${pick(['linear-gradient(lab(97 0 0), lab(92 0 0))', 'linear-gradient(oklch(0.98 0.01 90), oklch(0.95 0.01 90))', '-webkit-linear-gradient(#ffffff, #f2f2f2)', '-webkit-gradient(linear, left top, left bottom, from(#ffffff), to(#eeeeee))', 'linear-gradient(in oklab, #ffffff, #f0f0f0)'])};color:#222222;padding:6px">Other gradient</div>`,
        ...[
        `<p>Plain words</p>`,
        `<div style="background:#ffffff;color:#333333;padding:6px">White panel</div>`,
        `<div style="background:var(--paper,#ffffff);color:var(--ink,#222222);padding:6px">Variable panel</div>`,
        `<div style="background:linear-gradient(#ffffff,#f0f0f0);color:#222222;padding:6px">Light gradient</div>`,
        `<div style="background:#ffd700;color:#222222;padding:6px">Gold panel</div>`,
        `<div style="background:#003366;color:#ffffff;padding:6px">Brand band</div>`,
        `<div style="-webkit-text-fill-color:#111111;color:#111111">Filled text</div>`,
        `<div class="pseudo-panel">Pseudo panel</div>`,
        `<div style="background:#ffffff;color:#111111;/*">Open comment</div>`,
        `<div style="background:#ffffff;color:#111111;--x:'open">Open string</div>`,
        `<table width="600" bgcolor="#ffffff"><tr><td style="color:#444444">Cell text</td></tr></table>`,
        `<div style="background-color:#fff!important;color:#000!important">Important</div>`
        ].map((written) => () => written)
      ])()
    const sheet =
      `<style>@media (max-width:600px){.hide-mobile{display:none}} @media (min-width:601px){.hide-desktop{display:none}}` +
      ` .supported{display:none} @supports (display:block){.supported{display:block}} .unsupported{display:none} @supports (display:nonsense){.unsupported{display:block}}` +
      ` .variable{--shown:none;display:var(--shown)} .lone img:only-child{display:${pick(['none', 'inline'])}} .first-hidden img:first-child{display:none}` +
      ` img:not([data-vp-image]){display:${pick(['none', 'inline'])}} :has(> .marker){display:block} [data-vp]:empty{min-height:0}` +
      ` .pseudo-panel::before{content:'Before';background:#ffffff;color:#222222;display:block;padding:4px}` +
      `</style>`
    const parts: string[] = []
    for (let at = 0, total = 2 + Math.floor(next() * 4); at < total; at++) {
      if (next() < 0.65) parts.push(wrap(piece()))
      else parts.push(colour())
    }
    let rules = ''
    const body = parts.join('')
    for (const { kind, url, name } of pseudo) {
      const selector = `.${name}`
      rules +=
        kind === 'pb'
          ? `${selector}::before{content:'';display:block;width:30px;height:30px;background:url(${url})}`
          : kind === 'pc-sized'
            ? `${selector}::after{content:url(${url});display:inline-block;width:30px;height:30px}`
            : kind === 'pc-unsized'
              ? `${selector}::after{content:url(${url})}`
              : kind === 'pc-none'
                ? `${selector}::before{content:none;display:block;width:30px;height:30px;background:url(${url})}`
                : `${selector}::after{content:url(${url});display:inline-block;width:30px;height:30px;transform:translateX(-5000px)}`
    }
    // Some paint a picture behind the whole body, by its background attribute or its style
    // (chosen by index, so the seeded picks above stay as they were).
    const backed =
      index % 7 !== 3
        ? ''
        : index % 14 === 3
          ? `<body background="${image(40, 40)}">`
          : `<body style="background-image:url(${image(40, 40)});background-repeat:repeat-x">`
    documents.push({
      name: `corpus-${index}`,
      html: `${sheet}<style>${rules}</style>${backed}${body}`,
      images,
      dark: next() < 0.5,
      width: next() < 0.25 ? 500 : 640
    })
  }
  return documents
}
