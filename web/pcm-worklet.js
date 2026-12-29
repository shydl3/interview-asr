class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.frameSize = (options && options.processorOptions && options.processorOptions.frameSize) || 1600;
    this.buf = new Float32Array(this.frameSize);
    this.n = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;
    const chans = input.length;
    const frames = input[0].length;

    for (let i = 0; i < frames; i++) {
      let v = 0;
      for (let c = 0; c < chans; c++) v += input[c][i];
      v /= chans;
      this.buf[this.n++] = v;

      if (this.n === this.frameSize) {
        const out = new Int16Array(this.frameSize);
        let sumSq = 0;
        for (let j = 0; j < this.frameSize; j++) {
          let s = this.buf[j];
          if (s > 1) s = 1;
          else if (s < -1) s = -1;
          sumSq += s * s;
          out[j] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        this.port.postMessage(
          { pcm: out.buffer, rms: Math.sqrt(sumSq / this.frameSize) },
          [out.buffer]
        );
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm-capture", PcmCapture);
