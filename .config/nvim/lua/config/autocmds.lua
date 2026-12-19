-- Autocmds are automatically loaded on the VeryLazy event
-- Default autocmds that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/autocmds.lua
--
-- Add any additional autocmds here
-- with `vim.api.nvim_create_autocmd`
--
-- Or remove existing autocmds by their group name (which is prefixed with `lazyvim_` for the defaults)
-- e.g. vim.api.nvim_del_augroup_by_name("lazyvim_wrap_spell")

vim.api.nvim_create_autocmd("LspAttach", {
  callback = function(args)
    local client = vim.lsp.get_client_by_id(args.data.client_id)
    if not client or client.name ~= "jdtls" then
      return
    end

    for _, key in ipairs({ "gd", "gI", "<C-i>" }) do
      vim.keymap.set("n", key, vim.lsp.buf.definition, { buffer = args.buf, desc = "Go to Java definition" })
    end

    -- A terminal can send the same keycode for Ctrl-I and Tab. Keep Tab's
    -- buffer navigation mapping local so it wins for that legacy keycode.
    vim.keymap.set("n", "<Tab>", "<Cmd>bnext<CR>", { buffer = args.buf, desc = "Next buffer" })

    local function mouse_definition()
      local mouse = vim.fn.getmousepos()
      if mouse.winid ~= 0 and mouse.line > 0 then
        vim.api.nvim_set_current_win(mouse.winid)
        vim.api.nvim_win_set_cursor(mouse.winid, { mouse.line, math.max(mouse.column - 1, 0) })
      end
      vim.lsp.buf.definition()
    end
    vim.keymap.set("n", "<C-LeftMouse>", mouse_definition, { buffer = args.buf, desc = "Go to Java definition" })
    vim.keymap.set("n", "g<LeftMouse>", mouse_definition, { buffer = args.buf, desc = "Go to Java definition" })
  end,
})

-- Keep C++ formatting manual across projects.
vim.api.nvim_create_autocmd("FileType", {
  group = vim.api.nvim_create_augroup("ManualCppFormatting", { clear = true }),
  pattern = "cpp",
  callback = function(ev)
    vim.b[ev.buf].autoformat = false
  end,
})
