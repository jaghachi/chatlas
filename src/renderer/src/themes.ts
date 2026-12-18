// Shared palette for the transcript, branch cards and React Flow controls.
export const themes = {
  light: {
    label: 'Light', surface: '#ffffff', canvas: '#f7f9fa', sidebar: '#f4f6f7', raised: '#ffffff',
    text: '#20282f', secondary: '#46555d', muted: '#626f78', border: '#dfe5e7', dot: '#cbd4d8',
    accent: '#087969', onAccent: '#ffffff', tint: '#dff2ec', user: '#8d5d28', userTint: '#f8ecda', danger: '#aa3e35'
  },
  midnight: {
    label: 'Midnight', surface: '#181a26', canvas: '#11131f', sidebar: '#141621', raised: '#202332',
    text: '#f0f1f8', secondary: '#cccedc', muted: '#a0a5ba', border: '#343746', dot: '#32374f',
    accent: '#a8a6ff', onAccent: '#1a1736', tint: '#353455', user: '#ffd2a0', userTint: '#43372f', danger: '#ffaaa6'
  },
  nord: {
    label: 'Nord', surface: '#333b49', canvas: '#2c323e', sidebar: '#2f3642', raised: '#3b4353',
    text: '#eceff4', secondary: '#d8dee9', muted: '#bac5d6', border: '#505d6d', dot: '#4c566a',
    accent: '#88d1df', onAccent: '#17363d', tint: '#395765', user: '#ebcb8b', userTint: '#564945', danger: '#ffaaa6'
  },
  rosePine: {
    label: 'Rosé Pine', surface: '#211f30', canvas: '#191724', sidebar: '#1d1b2a', raised: '#29263b',
    text: '#e0def4', secondary: '#d4d1ec', muted: '#aaa4be', border: '#413d55', dot: '#423c59',
    accent: '#ebbcba', onAccent: '#381e30', tint: '#493348', user: '#c4a7e7', userTint: '#3c324e', danger: '#f29eb8'
  },
  solarizedDark: {
    label: 'Solarized Dark', surface: '#073642', canvas: '#002b36', sidebar: '#04313c', raised: '#0c404b',
    text: '#fdf6e3', secondary: '#eee8d5', muted: '#a1b7b8', border: '#27545c', dot: '#214b55',
    accent: '#6ccec3', onAccent: '#01302d', tint: '#164e51', user: '#f2c479', userTint: '#474436', danger: '#ffb09f'
  }
}
export type Theme = keyof typeof themes
