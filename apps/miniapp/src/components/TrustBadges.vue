<script setup lang="ts">
import btcLogo from "../assets/pay/btc.webp";
import usdtLogo from "../assets/pay/usdt.webp";
import waveLogo from "../assets/pay/wave.webp";
import starsLogo from "../assets/pay/stars.webp";

/** Every claim here must stay true of this app: no third-party seals we do not hold. */
const BADGES = [
  { a: "HTTPS", b: "Encrypted", d: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v2" },
  { a: "Admin", b: "Verified", d: "M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6zM8.5 12l2.5 2.5 4.5-5" },
  { a: "One-time", b: "No auto-renew", d: "M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6" },
];
</script>

<template>
  <div class="trust">
    <ul>
      <li v-for="x in BADGES" :key="x.a">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="x.d" /></svg>
        <span><b>{{ x.a }}</b><small>{{ x.b }}</small></span>
      </li>
    </ul>
    <div class="pays" aria-label="Accepted payments">
      <img :src="usdtLogo" alt="USDT" /><img :src="btcLogo" alt="Bitcoin" /><img :src="waveLogo" alt="Wave Money" /><img :src="starsLogo" alt="Telegram Stars" />
    </div>
  </div>
</template>

<style scoped>
.trust { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 4px 0 14px; color: #c9ccd3; }
ul { display: flex; justify-content: space-between; width: 100%; margin: 0; padding: 0; list-style: none; }
li { display: flex; align-items: center; gap: 6px; }
li span { display: flex; flex-direction: column; line-height: 1.2; }
li b { font-size: 12px; text-transform: uppercase; }
li small { font-size: 10.5px; }
.pays { display: flex; gap: 14px; }
.pays img { width: 30px; height: 30px; border-radius: 8px; object-fit: cover; }
</style>
