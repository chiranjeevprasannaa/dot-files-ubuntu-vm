local M = {}
local api = vim.api
local file = vim.fn.stdpath("state") .. "/dap-breakpoints.json"
local group = api.nvim_create_augroup("UserDapBreakpoints", { clear = true })
local saved = {}
local writable = true

local function read()
  if vim.fn.filereadable(file) == 0 then
    return {}
  end
  local data = vim.json.decode(table.concat(vim.fn.readfile(file), "\n"))
  assert(type(data) == "table", "Invalid breakpoint data")
  return data
end

local function write(path)
  if not writable then
    return
  end
  local tmp = file .. "." .. vim.fn.getpid()
  local ok, err = pcall(function()
    -- Preserve changes to other files made by a second Neovim instance.
    local data = path and read() or {}
    if path then
      data[path] = saved[path]
    end
    assert(vim.fn.writefile({ vim.json.encode(data) }, tmp, "s") == 0)
    assert(vim.uv.fs_rename(tmp, file))
  end)
  if not ok then
    vim.notify("Could not save breakpoints: " .. tostring(err), vim.log.levels.ERROR)
  end
end

local function save_buffer(buf)
  local path = api.nvim_buf_get_name(buf)
  if path == "" or vim.bo[buf].buftype ~= "" or not api.nvim_buf_is_loaded(buf) then
    return
  end
  local points = require("dap.breakpoints").get(buf)[buf] or {}
  for _, point in ipairs(points) do
    point.buf, point.state = nil, nil
  end
  local value = #points > 0 and points or nil
  if not vim.deep_equal(value, saved[path]) then
    saved[path] = value
    write(path)
  end
end

function M.init()
  local ok, data = pcall(read)
  if ok then
    saved = data
  else
    writable = false
    vim.notify("Cannot read saved breakpoints in " .. file, vim.log.levels.WARN)
  end

  api.nvim_create_autocmd("BufReadPost", {
    group = group,
    callback = function(ev)
      local points = saved[api.nvim_buf_get_name(ev.buf)]
      if not points then
        return
      end
      require("dap") -- Load the Lazy spec and sign definitions before restoring.
      local bp = require("dap.breakpoints")
      for _, point in ipairs(points) do
        if point.line <= api.nvim_buf_line_count(ev.buf) then
          bp.set({
            condition = point.condition,
            hit_condition = point.hitCondition,
            log_message = point.logMessage,
          }, ev.buf, point.line)
        end
      end
    end,
  })
end

function M.setup(dap)
  -- Save normal DAP commands immediately.
  local toggle, clear = dap.toggle_breakpoint, dap.clear_breakpoints
  dap.toggle_breakpoint = function(...)
    toggle(...)
    save_buffer(api.nvim_get_current_buf())
  end
  dap.clear_breakpoints = function()
    clear()
    saved = {}
    write()
  end

  -- The DAP UI also edits signs directly, bypassing dap.toggle_breakpoint.
  local function sync(buf)
    if api.nvim_buf_is_valid(buf) and not dap.listeners.before.event_stopped["dap.run_to_cursor"] then
      save_buffer(buf)
    end
  end
  dap.listeners.after.setBreakpoints["saved_breakpoints"] = function(_, _, _, request)
    local path = request.source and request.source.path
    if path then
      sync(vim.fn.bufnr(path))
    end
  end
  api.nvim_create_autocmd({ "BufWritePost", "BufUnload" }, {
    group = group,
    callback = function(ev)
      sync(ev.buf)
    end,
  })

  -- nvim-dap gathers signs at initialization. Load saved sources only then,
  -- so opening Neovim doesn't start language servers for every saved file.
  dap.listeners.before.event_initialized["saved_breakpoints"] = function()
    for path in pairs(saved) do
      if vim.fn.filereadable(path) == 1 then
        vim.fn.bufload(vim.fn.bufadd(path))
      end
    end
  end
end

function M.list()
  local items = {}
  for path, points in pairs(saved) do
    for _, point in ipairs(points) do
      local detail = point.condition or point.logMessage or point.hitCondition
      local label = vim.fn.fnamemodify(path, ":~:.") .. ":" .. point.line
      table.insert(items, { path = path, line = point.line, label = label .. (detail and "  " .. detail or "") })
    end
  end
  if #items == 0 then
    vim.notify("No breakpoints set")
    return
  end
  table.sort(items, function(a, b)
    return a.path < b.path or (a.path == b.path and a.line < b.line)
  end)
  vim.ui.select(items, {
    prompt = "Jump to breakpoint",
    format_item = function(item)
      return item.label
    end,
  }, function(item)
    if item then
      if vim.fn.filereadable(item.path) == 0 then
        vim.notify("Missing source file: " .. item.path, vim.log.levels.WARN)
        return
      end
      vim.cmd.edit(vim.fn.fnameescape(item.path))
      api.nvim_win_set_cursor(0, { math.min(item.line, api.nvim_buf_line_count(0)), 0 })
      vim.cmd("normal! zvzz")
    end
  end)
end

return M
