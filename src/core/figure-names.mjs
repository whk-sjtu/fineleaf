const types = {png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml'};
export const svgPolicy = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export function figureType(name) {
  if (typeof name !== 'string' || name.length > 255 || !/^[\w-][\w.-]*\.(?:png|jpe?g|webp|svg)$/i.test(name)) return null;
  return types[name.split('.').at(-1).toLowerCase()];
}

export function figureNames(document) {
  const names = new Set();
  for (const block of document?.blocks ?? []) {
    if (block.type !== 'figure') continue;
    for (const image of [block, ...(block.images ?? [])]) names.add(image.src.slice('figures/'.length));
  }
  return names;
}
