const maxBodyBytes = 1024 * 1024;
const maxHeaderBytes = 8192;

export class FrameReader {
  #buffer = Buffer.alloc(0);

  append(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  }

  next(eof = false) {
    while (this.#buffer.length) {
      if (/^content-(length|type):/i.test(this.#buffer.toString('ascii', 0, 24))) return this.#lsp(eof);
      const newline = this.#buffer.indexOf(10);
      if (newline < 0 && !eof) return this.#buffer.length <= maxBodyBytes ? null : this.#invalid('ndjson');
      const end = newline < 0 ? this.#buffer.length : newline;
      const line = this.#buffer.subarray(0, end);
      this.#buffer = this.#buffer.subarray(end + (newline < 0 ? 0 : 1));
      if (line.length > maxBodyBytes) return { style: 'ndjson', body: null };
      const body = line.toString('utf8').trim();
      if (body) return { style: 'ndjson', body };
    }
    return null;
  }

  #lsp(eof) {
    const separator = /\r?\n\r?\n/.exec(this.#buffer.toString('ascii', 0, maxHeaderBytes + 4));
    if (!separator) return eof || this.#buffer.length > maxHeaderBytes ? this.#invalid('lsp') : null;
    const fields = this.#buffer.toString('ascii', 0, separator.index).split(/\r?\n/);
    const lengths = fields.filter((line) => /^content-length:/i.test(line));
    const match = lengths.length === 1 && /^content-length:[ \t]*(\d+)[ \t]*$/i.exec(lengths[0]);
    const bytes = match ? Number(match[1]) : NaN;
    if (!Number.isInteger(bytes) || bytes > maxBodyBytes || separator.index > maxHeaderBytes) return this.#invalid('lsp');
    const start = separator.index + separator[0].length;
    const end = start + bytes;
    if (this.#buffer.length < end) return eof ? this.#invalid('lsp') : null;
    const body = this.#buffer.toString('utf8', start, end);
    this.#buffer = this.#buffer.subarray(end);
    return { style: 'lsp', body };
  }

  #invalid(style) {
    return { style, body: null, fatal: true };
  }
}

export function encodeFrame(message, style) {
  const json = JSON.stringify(message);
  if (style !== 'lsp') return json + '\n';
  const body = Buffer.from(json, 'utf8');
  return Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]);
}
