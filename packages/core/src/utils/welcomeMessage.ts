import { config } from "../config/index.js";

const SCRIPT_MAP: Record<string, string> = {
  a: "𝒶", b: "𝒷", c: "𝒸", d: "𝒹", e: "𝑒", f: "𝒻", g: "𝑔", h: "𝒽", i: "𝒾",
  j: "𝒿", k: "𝓀", l: "𝓁", m: "𝓂", n: "𝓃", o: "𝑜", p: "𝓅", q: "𝓆", r: "𝓇",
  s: "𝓈", t: "𝓉", u: "𝓊", v: "𝓋", w: "𝓌", x: "𝓍", y: "𝓎", z: "𝓏",
  A: "𝒜", B: "ℬ", C: "𝒞", D: "𝒟", E: "ℰ", F: "ℱ", G: "𝒢", H: "ℋ", I: "ℐ",
  J: "𝒥", K: "𝒦", L: "ℒ", M: "ℳ", N: "𝒩", O: "𝒪", P: "𝒫", Q: "𝒬", R: "ℛ",
  S: "𝒮", T: "𝒯", U: "𝒰", V: "𝒱", W: "𝒲", X: "𝒳", Y: "𝒴", Z: "𝒵",
};

const GOTHIC_MAP: Record<string, string> = {
  a: "𝔞", b: "𝔟", c: "𝔠", d: "𝔡", e: "𝔢", f: "𝔣", g: "𝔤", h: "𝔥", i: "𝔦",
  j: "𝔧", k: "𝔨", l: "𝔩", m: "𝔪", n: "𝔫", o: "𝔬", p: "𝔭", q: "𝔮", r: "𝔯",
  s: "𝔰", t: "𝔱", u: "𝔲", v: "𝔳", w: "𝔴", x: "𝔵", y: "𝔶", z: "𝔷",
  A: "𝔄", B: "𝔅", C: "ℭ", D: "𝔇", E: "𝔈", F: "𝔉", G: "𝔊", H: "ℌ", I: "ℑ",
  J: "𝔍", K: "𝔎", L: "𝔏", M: "𝔐", N: "𝔑", O: "𝔒", P: "𝔓", Q: "𝔔", R: "ℜ",
  S: "𝔖", T: "𝔗", U: "𝔘", V: "𝔙", W: "𝔚", X: "𝔛", Y: "𝔜", Z: "ℨ",
};

export function toCalligraphy(text: string): string {
  return Array.from(text).map((ch) => SCRIPT_MAP[ch] || ch).join("");
}

export function toGothic(text: string): string {
  return Array.from(text).map((ch) => GOTHIC_MAP[ch] || ch).join("");
}

/**
 * Stylish calligraphy + gothic first-time welcome message that sounds genuinely human and warm
 */
export function buildWelcomeMessage(userName?: string, prefix = config.botPrefix): string {
  const brand = toGothic(config.botName || "OmniBot");
  const cleanName = (userName || "").trim();
  const greeting = cleanName
    ? `${toCalligraphy("hey")} ${toCalligraphy(cleanName)} — ${toCalligraphy("glad you made it.")}`
    : `${toCalligraphy("hey there — glad you made it.")}`;

  return [
    `✦ 𝓦𝓮𝓵𝓬𝓸𝓶𝓮 𝓽𝓸 ${brand} ✦`,
    ``,
    greeting,
    ``,
    toCalligraphy("you're officially plugged in. whenever you need a track, a video, a clean hd profile pic, or something saved quietly — just drop a line and i've got you."),
    ``,
    `◦ \`${prefix}play\` — ${toCalligraphy("pull up any song fast")}`,
    `◦ \`${prefix}savepfp\` — ${toCalligraphy("grab a crisp profile photo")}`,
    `◦ \`${prefix}help\` — ${toCalligraphy("peek at everything else")}`,
    ``,
    `${toCalligraphy("make yourself at home.")} 🖤`,
  ].join("\n");
}
