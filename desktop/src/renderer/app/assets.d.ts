// Vite turns image imports into their served URL.
declare module '*.png' {
  const url: string;
  export default url;
}
