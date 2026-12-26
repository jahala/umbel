// Files the binary carries as text, imported with { type: 'text' }.
declare module '*.sh' {
  const text: string;
  export default text;
}
declare module '*/opencode-plugin.js' {
  const text: string;
  export default text;
}
