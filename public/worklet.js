// Mixes the input to mono, downsamples it to 16 kHz and posts 20 ms frames to the main thread.
// When nothing is connected or playing it still posts silence, so the voice detector can see
// that a turn has ended.
class Downsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.acc = 0;
    this.accN = 0;
    this.pos = 0;
    this.out = new Float32Array(320);
    this.o = 0;
  }
  process(inputs) {
    const input = inputs[0];
    const chans = input ? input.length : 0;
    const n = chans ? input[0].length : 128;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < chans; c++) s += input[c][i];
      this.acc += chans ? s / chans : 0;
      this.accN++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        this.out[this.o++] = this.acc / this.accN;
        this.acc = 0;
        this.accN = 0;
        if (this.o === this.out.length) {
          this.port.postMessage(this.out.slice(0));
          this.o = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('downsampler', Downsampler);
