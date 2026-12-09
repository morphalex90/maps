// Car radio: P toggles it on/off. Plays local tracks from public/radio/ (gitignored: they're
// copyrighted, so they stay on your machine). Missing file = radio says "no signal".

const STATIONS = [{ name: 'Radio Frasky', track: 'Dj Frasky - Pronto Carabinieri', src: 'radio/pronto-carabinieri.mp3' }];
const VOLUME = 0.5;

export class Radio {
  on = false;
  muted = false;
  station = STATIONS[0];
  el = null;

  /** Toggles the radio. Resolves to the toast text to show. */
  async toggle() {
    this.on = !this.on;
    if (!this.on) {
      this.el?.pause();
      return { title: 'Radio OFF', sub: '' };
    }
    if (!this.el) {
      this.el = new Audio(import.meta.env.BASE_URL + this.station.src);
      this.el.loop = true;
    }
    this.el.volume = this.muted ? 0 : VOLUME;
    try {
      await this.el.play();
      return { title: this.station.name, sub: `♪ ${this.station.track}` };
    } catch {
      this.on = false;
      return { title: 'Radio: no signal', sub: `Missing public/${this.station.src}` };
    }
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.el) this.el.volume = muted ? 0 : VOLUME;
  }
}
