local M = {}

local function rgw(dap)
  local session = dap.session()
  if session and session.config.type == "rgw_attach" then
    return session
  end
end

function M.ready(dap)
  local session = rgw(dap)
  if session and not session.stopped_thread_id then
    vim.notify("RGW is running or attaching. Wait for a stop or click Pause.")
    return false
  end
  return true
end

function M.step(action)
  return function()
    local dap = require("dap")
    if M.ready(dap) then
      dap[action]()
    end
  end
end

function M.pause()
  local dap = require("dap")
  local session = rgw(dap)
  if not session then
    return dap.pause()
  end
  if session.stopped_thread_id then
    return
  end
  -- GDB uses interrupt -a. A thread ID avoids nvim-dap's picker.
  local id = next(session.threads)
  if not id then
    return vim.notify("RGW is still attaching.")
  end
  dap.pause(id)
end

function M.install()
  -- nvim-dap-ui's winbar invokes these handlers directly, bypassing keymaps.
  require("dapui.controls")
  local buttons = _G._dapui
  for _, action in ipairs({ "step_over", "step_into", "step_out" }) do
    buttons[action] = M.step(action)
  end
  buttons.play = function()
    local dap = require("dap")
    local session = dap.session()
    if session and not session.stopped_thread_id then
      return M.pause()
    end
    dap.continue()
  end
end

return M
