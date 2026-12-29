import { mount } from "./app";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-600.css";
import "./styles.css";
import "./workbench.css";
import "@xterm/xterm/css/xterm.css";
import "./desk.css";
import "./focus.css";
import "./peer.css";
import "./modes.css";

const root = document.getElementById("root");
if (root) mount(root);
