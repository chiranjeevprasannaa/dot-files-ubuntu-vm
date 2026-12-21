-- RGW has hundreds of workers. Render the stopped thread using dap-ui's
-- normal frame navigation, and fetch the other stacks only on demand.
return function()
  local dap = require("dap")
  local stacks = require("dapui").elements.stacks
  local config = require("dapui.config")
  local Canvas = require("dapui.render.canvas")
  local client = require("dapui.client")(dap.session, require("dap.breakpoints"))
  local render_all = stacks.render
  local all = false
  local update
  -- The original stacks element already schedules redraws on DAP events.
  -- Supply only the selected thread to this second renderer.
  client.listen = setmetatable({
    threads = function(callback) update = callback end,
  }, { __index = function() return function() end end })
  local threads = require("dapui.components.threads")(client, function()
    stacks.render()
  end)
  stacks.render = function()
    local session = dap.session()
    if all or not session or session.config.type ~= "rgw_attach" then
      return render_all()
    end
    local thread = session.threads[session.stopped_thread_id]
    local canvas = Canvas.new()
    if thread and thread.frames then
      update({ response = { threads = { thread } } })
      threads.render(canvas)
    end
    canvas:render_buffer(stacks.buffer(), config.element_mapping("stacks"))
  end
  vim.api.nvim_create_user_command("RGWToggleStacks", function()
    all = not all
    require("nio").run(stacks.render)
  end, { desc = "Toggle all RGW worker stacks" })
end
