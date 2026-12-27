// Shared by the packaged launcher, doctor and the server's repair response.
export const installMessages = {
  en: {
    worker: "The MCP task worker could not start. Run bun add -g --force delegatus-cli@latest and restart Delegatus.",
    node: "Install Node.js 20.9 or later from nodejs.org and add node to the Delegatus service PATH, then restart Delegatus.",
  },
  uk: {
    worker: "Не вдалося запустити обробник завдань MCP. Виконайте bun add -g --force delegatus-cli@latest і перезапустіть Delegatus.",
    node: "Встановіть Node.js 20.9 або новішу версію з nodejs.org, додайте node до PATH служби Delegatus і перезапустіть Delegatus.",
  },
};
