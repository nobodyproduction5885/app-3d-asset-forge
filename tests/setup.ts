class NodeFileReader {
  result: string | ArrayBuffer | null = null;
  error: DOMException | null = null;
  onloadend: ((this: FileReader, event: ProgressEvent<FileReader>) => unknown) | null = null;

  readAsArrayBuffer(blob: Blob) {
    void blob.arrayBuffer().then((result) => {
      this.result = result;
      this.finish();
    });
  }

  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((result) => {
      const bytes = new Uint8Array(result);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
      this.finish();
    });
  }

  private finish() {
    this.onloadend?.call(this as unknown as FileReader, { target: this } as unknown as ProgressEvent<FileReader>);
  }
}

Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: NodeFileReader });
