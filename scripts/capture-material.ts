// Run through the gate wrapper from a registered stage in an isolated
// installation. The existing browser drivers own all scenarios and assertions.
import { produceMaterials } from "../src/lib/artifact/materialGit";

const [driver, filter] = process.argv.slice(2);
if (!driver || !filter) throw new Error("expected driver and test filter or geometry case");
const files = await produceMaterials(driver, filter);
console.error("Collected media. Checkout origin remains unknown without independent capture evidence.");
for (const file of files) console.log(file);
