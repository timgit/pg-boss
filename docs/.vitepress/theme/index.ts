import DefaultTheme from 'vitepress/theme'
import { useRoute, type Theme } from 'vitepress'
import { h } from 'vue'
import './custom.css'

const PRO_FOOTER_LINKS = [
  ['Terms', 'https://buy.pgboss.io/terms'],
  ['Refunds', '/pro/#refunds'],
  ['Privacy policy', '/privacy'],
]

const isPro = (path: string) => path === '/pro' || path.startsWith('/pro/')

export default {
  extends: DefaultTheme,
  // The Pro pages end with links to the license, the refund policy and the privacy policy.
  Layout () {
    const route = useRoute()
    return h(DefaultTheme.Layout, null, {
      'doc-after': () => isPro(route.path)
        ? h('footer', { class: 'pro-footer' }, PRO_FOOTER_LINKS.map(([text, href]) => h('a', { href }, text)))
        : null,
    })
  },
} satisfies Theme
