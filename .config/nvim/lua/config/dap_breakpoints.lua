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
    require("dapui").elements.breakpoints.render()
  end
  dap.clear_breakpoints = function()
    clear()
    saved = {}
    write()
    require("dapui").elements.breakpoints.render()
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

local function entries()
  local items = {}
  for path, points in pairs(saved) do
    local buf = vim.fn.bufnr(path)
    if vim.fn.bufloaded(buf) == 1 then
      points = require("dap.breakpoints").get(buf)[buf] or {}
    end
    for _, point in ipairs(points) do
      local detail = point.condition or point.logMessage or point.hitCondition
      local suffix = ":" .. point.line .. (detail and "  " .. detail or "")
      table.insert(items, { path = path, line = point.line, suffix = suffix })
    end
  end
  table.sort(items, function(a, b)
    return a.path < b.path or (a.path == b.path and a.line < b.line)
  end)
  return items
end

local function jump(item)
  if item then
    if vim.fn.filereadable(item.path) == 0 then
      vim.notify("Missing source file: " .. item.path, vim.log.levels.WARN)
      return
    end
    vim.cmd.edit(vim.fn.fnameescape(item.path))
    api.nvim_win_set_cursor(0, { math.min(item.line, api.nvim_buf_line_count(0)), 0 })
    vim.cmd("normal! zvzz")
  end
end

function M.list()
  local items = entries()
  if #items == 0 then
    vim.notify("No breakpoints set")
    return
  end
  vim.ui.select(items, {
    prompt = "Jump to breakpoint",
    format_item = function(item)
      return vim.fn.fnamemodify(item.path, ":~:.") .. item.suffix
    end,
  }, jump)
end

-- One row per breakpoint, including saved sources that aren't open yet.
function M.pane(element, dap)
  local rows = {}
  local function render()
    local buf = element.buffer()
    rows = entries()
    local lines = {}
    for i, item in ipairs(rows) do
      lines[i] = vim.fn.fnamemodify(item.path, ":t") .. item.suffix
    end
    vim.bo[buf].modifiable = true
    api.nvim_buf_set_lines(buf, 0, -1, false, lines)
    vim.bo[buf].modifiable = false
  end
  element.render = render

  local function remove()
    local first, last = vim.fn.line("."), vim.fn.line(".")
    if vim.fn.mode() ~= "n" then
      local anchor = vim.fn.line("v")
      first, last = math.min(first, anchor), math.max(last, anchor)
      vim.cmd("normal! " .. string.char(27))
    end
    local bp = require("dap.breakpoints")
    local changed = {}
    for i = first, last do
      local item = rows[i]
      if item then
        local buf = vim.fn.bufadd(item.path)
        vim.fn.bufload(buf)
        bp.remove(buf, item.line)
        changed[buf] = true
      end
    end
    for buf in pairs(changed) do
      changed[buf] = bp.get(buf)[buf] or {}
      save_buffer(buf)
    end
    for _, session in pairs(dap.sessions()) do
      session:set_breakpoints(changed)
    end
    render()
  end

  local opts = { buffer = element.buffer(), nowait = true }
  vim.keymap.set("n", "v", "V", opts)
  vim.keymap.set({ "n", "x" }, "x", remove, opts)
  vim.keymap.set("n", "l", function()
    local item = rows[vim.fn.line(".")]
    if not item then
      return
    end
    for _, win in ipairs(api.nvim_tabpage_list_wins(0)) do
      local buf = api.nvim_win_get_buf(win)
      if vim.bo[buf].buftype == "" or vim.bo[buf].filetype == "snacks_dashboard" then
        api.nvim_set_current_win(win)
        return jump(item)
      end
    end
    vim.cmd("vnew")
    jump(item)
  end, opts)
end

return M
