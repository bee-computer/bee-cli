// Files imported with `with { type: "file" }` resolve to a path that is valid
// both in `bun run` and inside a `bun build --compile` binary.
declare module "*.der" {
  const path: string;
  export default path;
}
