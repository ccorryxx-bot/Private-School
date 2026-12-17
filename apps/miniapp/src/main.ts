import { createApp } from "vue";
import App from "./App.vue";
import { installContentGuard } from "./lib/contentGuard";
import "./styles.css";

installContentGuard();
createApp(App).mount("#app");
