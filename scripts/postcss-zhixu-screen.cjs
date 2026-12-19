// Apply a warm palette to our existing CSS on screens. Keep print styles,
// status colors, charts, image URLs and third-party styles intact.
const preserve = /(?:^|,)\s*\.(?:dv-|dockview|monaco)|:root|\.login-story|\.company-gate|\.gate-|\.desktop-chrome|\.domain-rail|\.domain-account|chart|status|warning|success|reject|danger|error|print|badge|toast|invalid|skeleton|backdrop|overlay|stock-low|priority|shortcut-icon|\.dark/i;
const paint = /^(?:(?:background|border|outline)(?:-[a-z]+)*|color|box-shadow|accent-color|text-shadow)$/;

function warmColor(input) {
  const hex = input.length <= 5
    ? [...input.slice(1)].map(digit => digit + digit).join("")
    : input.slice(1);
  const [red, green, blue] = hex.match(/../g).map(pair => Number.parseInt(pair, 16));
  const spread = blue - red;
  if (spread < 3 || green - red <= spread * 0.08 || green - red >= spread * 0.78) return input;

  const light = red * 0.23 + green * 0.62 + blue * 0.15;
  let rgb;
  if (spread > 63 || (blue >= 248 && spread >= 14)) {
    rgb = light > 234 ? "fff6f2" : light > 218 ? "fbe9e3" : light > 192 ? "f5d4c9"
      : light > 155 ? "eaa08d" : light > 125 ? "df563b" : light > 92 ? "cd462d"
      : light > 68 ? "b73d26" : "863322";
  } else {
    const gray = Math.round(light - (light > 100 && light < 180 ? 7 : 0));
    rgb = [gray, gray + 1, gray - 2].map(value =>
      Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0")
    ).join("");
  }
  return "#" + rgb + hex.slice(6);
}

function screenRules(source, target) {
  for (const rule of source.nodes) {
    if (rule.type === "atrule" && rule.nodes && ["media", "supports", "container"].includes(rule.name)
        && !/\bprint\b/i.test(rule.params)) {
      const group = rule.clone({ nodes: [] });
      screenRules(rule, group);
      if (group.nodes.length) target.append(group);
      continue;
    }
    if (rule.type !== "rule" || preserve.test(rule.selector)) continue;
    const colors = rule.clone({ nodes: [] });
    for (const decl of rule.nodes) {
      if (decl.type !== "decl" || !paint.test(decl.prop) || /url\(/i.test(decl.value)) continue;
      const value = decl.value.replace(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b/gi, warmColor);
      if (value !== decl.value) colors.append(decl.clone({ value }));
    }
    if (colors.nodes.length) target.append(colors);
  }
}

module.exports = () => ({
  postcssPlugin: "zhixu-screen-palette",
  OnceExit(root, { postcss, result }) {
    const file = (result.opts.from ?? "").replace(/\\/g, "/");
    if (!/(^|\/)app\//.test(file) || /(^|\/)(node_modules\/|zhixu-theme\.css$)/.test(file)) return;
    const screen = postcss.atRule({ name: "media", params: "screen" });
    screenRules(root, screen);
    if (screen.nodes?.length) root.append(screen);
  },
});
