/// <reference types="vite/client" />

declare module 'mapshaper' {
  const mapshaper: {
    applyCommands(
      command: string,
      inputFiles: Record<string, string>,
    ): Promise<Record<string, string | Uint8Array>>;
  };
  export default mapshaper;
}
