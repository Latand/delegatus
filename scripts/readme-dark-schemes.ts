const schemes = ["01-project", "03-legat", "05-ticker", "06-orchestrator-map"];
const [option, ...extraOptions] = Bun.argv.slice(2);
if ((option !== undefined && option !== "--check") || extraOptions.length > 0) {
  console.error("Usage: bun scripts/readme-dark-schemes.ts [--check]");
  process.exit(1);
}

const openingTag = /<svg\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/;
const backing = '<rect width="100%" height="100%" fill="#0d1117"/>';

for (const name of schemes) {
  const source = new URL(`../public/brand/schemes/en/${name}.svg`, import.meta.url);
  const variantPath = `docs/assets/readme/${name}-on-dark.svg`;
  const variant = Bun.file(new URL(`../${variantPath}`, import.meta.url));
  const canonical = Buffer.from(await Bun.file(source).arrayBuffer());
  // Latin-1 gives the tag match a byte offset while the SVG itself stays in the buffer.
  const tag = openingTag.exec(canonical.toString("latin1"));
  if (!tag) throw new Error(`Missing opening <svg> tag in ${name}.svg`);

  const offset = tag.index + tag[0].length;
  const newline = canonical[offset] === 13 && canonical[offset + 1] === 10 ? "\r\n" : "\n";
  const expected = Buffer.concat([
    canonical.subarray(0, offset),
    Buffer.from(newline + backing),
    canonical.subarray(offset),
  ]);

  if (option === "--check") {
    if (!(await variant.exists()) || !expected.equals(Buffer.from(await variant.arrayBuffer()))) {
      console.error(`${variantPath} needs regeneration`);
      process.exitCode = 1;
    }
  } else {
    await Bun.write(variant, expected);
  }
}
