/** 按字节查找换行符，每个输入块只扫描一次，完整消息才做 UTF-8 解码。 */
export class JsonLineReader {
  private parts: Buffer[] = [];
  private size = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer, consume: (line: string) => void): boolean {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(offset, end);
      this.size += part.length;
      if (this.size > this.maxBytes) {
        this.reset();
        return false;
      }
      if (newline < 0) {
        this.parts.push(part);
        return true;
      }
      const line = this.parts.length
        ? Buffer.concat([...this.parts, part], this.size)
        : part;
      this.reset();
      if (line.length) consume(line.toString('utf8'));
      offset = end + 1;
    }
    return true;
  }

  private reset(): void {
    this.parts = [];
    this.size = 0;
  }
}
