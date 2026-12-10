// A Markdown file imported with `with { type: "text" }` is its text. Bun embeds it in the compiled program.
declare module "*.md" {
  const text: string;
  export default text;
}
