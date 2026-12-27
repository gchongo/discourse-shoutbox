import ShoutboxPage from "../components/shoutbox-page.gjs";

// The route's controller is reached as @controller. A strict-mode template
// exported on its own has no `this` — `{{this.tag}}` compiles to `undefined`
// and the page would never learn that the tag changed.
export default <template>
  <ShoutboxPage @tag={{@controller.tag}} @view={{@controller.view}} />
</template>
