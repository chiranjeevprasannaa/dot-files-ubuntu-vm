-- Keymaps are loaded on the VeryLazy event.

vim.keymap.set("n", "cp", function()
  vim.fn.setreg("+", vim.api.nvim_buf_get_lines(0, 0, -1, false), "V")
  vim.notify("Buffer copied to clipboard")
end, { desc = "Copy buffer to clipboard" })

vim.keymap.set("n", "pst", function()
  local lines = vim.fn.getreg("+", 1, true)
  vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)
end, { desc = "Replace buffer with clipboard" })

vim.keymap.set("i", "jk", "<Esc>", { desc = "Exit insert mode" })
vim.keymap.set("t", "jk", "<C-\\><C-n>", { desc = "Exit terminal mode" })
vim.keymap.set("i", "<C-e>", "<End>", { desc = "Move to end of line" })
vim.keymap.set({ "n", "i" }, "<D-s>", "<Cmd>write<CR>", { desc = "Save file" })
vim.keymap.set("n", "<Tab>", "<Cmd>bnext<CR>", { desc = "Next buffer" })
vim.keymap.set("n", "<S-Tab>", "<Cmd>bprevious<CR>", { desc = "Previous buffer" })
vim.keymap.set("n", "<leader>c", function() Snacks.bufdelete() end, { desc = "Close buffer" })
vim.keymap.set("n", "<leader>/", "gcc", { remap = true, desc = "Toggle comment on line" })
vim.keymap.set("x", "<leader>/", "gc", { remap = true, desc = "Toggle comment on selection" })
vim.keymap.set(
  { "n", "x" },
  "<leader>fw",
  LazyVim.pick("live_grep", { regex = false, args = { "--word-regexp" } }),
  { desc = "Find word in project" }
)

local last_file_window
vim.keymap.set("n", "<leader>o", function()
  if vim.bo.filetype == "neo-tree" then
    if last_file_window and vim.api.nvim_win_is_valid(last_file_window) then
      vim.api.nvim_set_current_win(last_file_window)
    else
      vim.cmd("wincmd p")
    end
    return
  end

  last_file_window = vim.api.nvim_get_current_win()
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    if vim.bo[vim.api.nvim_win_get_buf(win)].filetype == "neo-tree" then
      vim.api.nvim_set_current_win(win)
      return
    end
  end
  vim.cmd("Neotree show")
end, { desc = "Switch focus between file and Neo-tree" })

vim.keymap.set("n", "<F5>", function()
  if vim.bo.filetype ~= "cpp" then
    vim.notify("Open a C++ file to compile and run", vim.log.levels.WARN)
    return
  end

  local source = vim.api.nvim_buf_get_name(0)
  if source == "" then
    vim.notify("Save the C++ file before running it", vim.log.levels.ERROR)
    return
  end
  local source_dir = vim.fn.fnamemodify(source, ":h")
  local input = source_dir .. "/input.txt"
  local output = source_dir .. "/output.txt"
  local error_file = source_dir .. "/compilation_error.txt"
  local function write_error(contents)
    local file = assert(io.open(error_file, "wb"))
    file:write(contents)
    file:close()
  end
  local saved, save_error = pcall(vim.cmd, "write")
  if not saved then
    write_error("Could not save " .. source .. ": " .. tostring(save_error) .. "\n")
    vim.notify("Could not save C++ file; see compilation_error.txt", vim.log.levels.ERROR)
    return
  end

  local compiler = vim.fn.exepath("clang++")
  if compiler == "" then
    compiler = vim.fn.exepath("g++")
  end
  if compiler == "" then
    local message = "No C++ compiler found (clang++ or g++)"
    write_error(message .. "\n")
    vim.notify(message, vim.log.levels.ERROR)
    return
  end

  local binary = vim.fn.tempname()
  vim.system({ compiler, "-std=c++17", "-Wall", "-Wextra", source, "-o", binary }, { text = true }, function(result)
    vim.schedule(function()
      if result.code ~= 0 then
        local message = result.stderr or result.stdout or "Compilation failed"
        write_error(message)
        local errors = vim.split(message, "\n", { plain = true })
        vim.notify("Compilation failed; see compilation_error.txt:\n" .. table.concat(vim.list_slice(errors, 1, 5), "\n"), vim.log.levels.ERROR)
        return
      end

      local stdin = ""
      if vim.fn.filereadable(input) == 1 then
        local input_file = assert(io.open(input, "rb"))
        stdin = input_file:read("*a")
        input_file:close()
      end

      vim.system({ "sh", "-c", 'exec "$1" 2>&1', "sh", binary }, { text = true, stdin = stdin }, function(run_result)
        vim.schedule(function()
          vim.fn.delete(binary)
          local output_tmp = output .. ".tmp." .. vim.fn.getpid() .. "." .. vim.uv.hrtime()
          local output_file = assert(io.open(output_tmp, "wb"))
          output_file:write(run_result.stdout or "")
          output_file:close()
          local renamed, rename_error = os.rename(output_tmp, output)
          if not renamed then
            vim.fn.delete(output_tmp)
            vim.notify("Could not update output.txt: " .. rename_error, vim.log.levels.ERROR)
            return
          end
          if run_result.code == 0 then
            write_error("")
            vim.notify("Compiled and ran successfully; output.txt replaced")
          else
            write_error("Program exited with code " .. tostring(run_result.code) .. "\n" .. (run_result.stdout or ""))
            vim.notify("Program exited with code " .. tostring(run_result.code) .. "; see compilation_error.txt", vim.log.levels.ERROR)
          end
        end)
      end)
    end)
  end)
end, { desc = "Compile and run current C++ file" })
