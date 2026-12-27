// Keep the OS runtime and display. Desktop, dev and foreground fixtures get
// a disposable home as well as an explicit workspace. Never inherit service
// secrets, profile overrides, a user's npm configuration or model settings.
export function isolatedHome(home:string) {
  const env:Record<string,string>={}
  for(const [name,value] of Object.entries(process.env)) {
    if(value && /^(path|pathext|systemroot|windir|systemdrive|comspec|temp|tmp|tmpdir|lang|lc_.*|tz|display|wayland_display|xauthority|xdg_runtime_dir|xdg_session_type|dbus_session_bus_address)$/i.test(name))
      env[name]=value
  }
  return { ...env,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
    XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home,XDG_STATE_HOME:home }
}
